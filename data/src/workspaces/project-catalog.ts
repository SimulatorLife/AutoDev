import { closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { resolveAutodevConfigDirectory } from "../config/consumer-paths.ts";
import { atomicWriteSync } from "../files/atomic-write.ts";
import { tryAcquireDirectoryLease } from "../files/directory-lease.ts";
import { isPathWithin, resolveExistingPhysicalDirectory } from "../files/path-containment.ts";
import {
    checkoutIdForIdentity,
    identifyProject,
    isUserControlledProjectDirectory,
    physicalProjectDirectoryIdentity,
    type ProjectDirectoryIdentity,
    type ProjectIdentity,
    type ProjectIdentityKind,
    projectIdForIdentity
} from "./project-identity.ts";
import { nearestRepositoryBoundary } from "./repository-identity.ts";

export const OBSERVED_PROJECT_CATALOG_SCHEMA = "autodev-observed-project-v1";

const CATALOG_DIRECTORY_NAME = "observed-projects";
const SNAPSHOT_FILE_PATTERN = /^checkout-[0-9a-f]{64}\.json$/u;
const MAX_SNAPSHOT_BYTES = 32 * 1024;
const MAX_CATALOG_FILES = 512;
const MAX_CATALOG_ENTRIES = MAX_CATALOG_FILES * 2;
export const MAX_PROJECT_RESOLUTION_PATHS = 32;
const DECIMAL_IDENTITY_PATTERN = /^(?:0|[1-9][0-9]*)$/u;
const SNAPSHOT_NAME_COLLATOR = new Intl.Collator("en");

export interface ObservedProjectCatalogOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly home?: string;
}

export type ObservedProjectCatalogRead =
    | {
          readonly status: "valid";
          readonly directory: string;
          readonly projects: readonly ProjectIdentity[];
      }
    | {
          readonly status: "unavailable";
          readonly directory: string;
          readonly projects: readonly [];
          readonly reason: string;
      }
    | {
          readonly status: "invalid";
          readonly directory: string;
          readonly projects: readonly [];
          readonly reason: string;
      };

type ObservedProjectCatalogSnapshot =
    | (Extract<ObservedProjectCatalogRead, { status: "valid" }> & { readonly entryCount: number })
    | Exclude<ObservedProjectCatalogRead, { status: "valid" }>;

export interface ProjectObservationWrite {
    readonly catalogPath: string;
    readonly project: ProjectIdentity;
    readonly changed: boolean;
}

export interface ProjectObservationAdmission {
    readonly isCanonicalProjectRootAdmissible: (projectRoot: string) => boolean;
    readonly expectedSelection?: {
        readonly directory: string;
        readonly identity: ProjectDirectoryIdentity;
        readonly project: Pick<ProjectIdentity, "projectId" | "checkoutId" | "projectRoot" | "checkoutRoot">;
    };
}

export class ObservedProjectCatalogError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ObservedProjectCatalogError";
    }
}

/**
A cooperating writer owns the catalog; this observation has not published anything.
*/
export class ObservedProjectCatalogBusyError extends ObservedProjectCatalogError {
    constructor() {
        super("Observed project catalog is busy.");
        this.name = "ObservedProjectCatalogBusyError";
    }
}

function configuredCatalogDirectory(options: ObservedProjectCatalogOptions): string {
    const configDirectory = path.resolve(resolveAutodevConfigDirectory(options.environment, options.home));
    return path.join(configDirectory, CATALOG_DIRECTORY_NAME);
}

function isNotFound(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isPrivateMode(mode: number): boolean {
    return process.platform === "win32" || (mode & 0o077) === 0;
}

function assertPrivateDirectory(directory: string): string {
    let entry;
    try {
        entry = lstatSync(directory);
    } catch {
        throw new ObservedProjectCatalogError("Observed project catalog directory is unavailable.");
    }
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isPrivateMode(entry.mode)) {
        throw new ObservedProjectCatalogError("Observed project catalog directory is unsafe.");
    }
    try {
        const physicalDirectory = realpathSync(directory);
        if (physicalDirectory !== directory) {
            throw new ObservedProjectCatalogError("Observed project catalog directory is redirected.");
        }
        return physicalDirectory;
    } catch (error) {
        if (error instanceof ObservedProjectCatalogError) throw error;
        throw new ObservedProjectCatalogError("Observed project catalog directory is unavailable.");
    }
}

function existingCatalogDirectory(options: ObservedProjectCatalogOptions): string | null {
    const directory = configuredCatalogDirectory(options);
    let configEntry;
    try {
        configEntry = lstatSync(path.dirname(directory));
    } catch (error) {
        if (isNotFound(error)) return null;
        throw new ObservedProjectCatalogError("Consumer config directory could not be inspected safely.");
    }
    if (!configEntry.isDirectory() || configEntry.isSymbolicLink()) {
        throw new ObservedProjectCatalogError("Consumer config directory is unsafe.");
    }
    let configRoot: string;
    try {
        configRoot = realpathSync(path.dirname(directory));
    } catch {
        throw new ObservedProjectCatalogError("Consumer config directory is unavailable.");
    }
    const catalogDirectory = path.join(configRoot, CATALOG_DIRECTORY_NAME);
    let catalogEntry;
    try {
        catalogEntry = lstatSync(catalogDirectory);
    } catch (error) {
        if (isNotFound(error)) return null;
        throw new ObservedProjectCatalogError("Observed project catalog could not be inspected safely.");
    }
    if (!catalogEntry.isDirectory() || catalogEntry.isSymbolicLink() || !isPrivateMode(catalogEntry.mode)) {
        throw new ObservedProjectCatalogError("Observed project catalog directory is unsafe.");
    }
    return assertPrivateDirectory(catalogDirectory);
}

function ensureCatalogDirectory(options: ObservedProjectCatalogOptions): string {
    const configuredDirectory = path.dirname(configuredCatalogDirectory(options));
    try {
        const configEntry = lstatSync(configuredDirectory);
        if (!configEntry.isDirectory() || configEntry.isSymbolicLink()) {
            throw new ObservedProjectCatalogError("Consumer config directory is unsafe.");
        }
    } catch (error) {
        if (!isNotFound(error)) {
            if (error instanceof ObservedProjectCatalogError) throw error;
            throw new ObservedProjectCatalogError("Consumer config directory could not be inspected safely.");
        }
        try {
            mkdirSync(configuredDirectory, { recursive: true, mode: 0o700 });
        } catch {
            throw new ObservedProjectCatalogError("Consumer config directory could not be created safely.");
        }
    }

    let configRoot: string;
    try {
        const configEntry = lstatSync(configuredDirectory);
        if (!configEntry.isDirectory() || configEntry.isSymbolicLink()) {
            throw new ObservedProjectCatalogError("Consumer config directory is unsafe.");
        }
        configRoot = realpathSync(configuredDirectory);
    } catch (error) {
        if (error instanceof ObservedProjectCatalogError) throw error;
        throw new ObservedProjectCatalogError("Consumer config directory is unavailable.");
    }

    const directory = path.join(configRoot, CATALOG_DIRECTORY_NAME);
    try {
        mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw new ObservedProjectCatalogError("Observed project catalog directory could not be created safely.");
        }
    }
    return assertPrivateDirectory(directory);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDirectoryIdentity(value: unknown): value is ProjectDirectoryIdentity {
    if (!isRecord(value) || !hasExactKeys(value, ["device", "inode"])) return false;
    return (
        typeof value.device === "string" &&
        DECIMAL_IDENTITY_PATTERN.test(value.device) &&
        typeof value.inode === "string" &&
        DECIMAL_IDENTITY_PATTERN.test(value.inode)
    );
}

function isValidAbsolutePath(value: unknown): value is string {
    if (typeof value !== "string" || !path.isAbsolute(value) || path.resolve(value) !== value) return false;
    return !Array.from(value).some((character) => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
    });
}

function isValidBranch(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        !Array.from(value).some((character) => {
            const code = character.charCodeAt(0);
            return code <= 0x20 || code === 0x7f;
        })
    );
}

function isValidRemoteRepositoryId(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const parts = value.split("/");
    return (
        parts.length === 2 &&
        parts.every(
            (part) =>
                part.length > 0 &&
                !Array.from(part).some((character) => {
                    const code = character.charCodeAt(0);
                    return code <= 0x20 || code === 0x7f;
                })
        )
    );
}

function isSameIdentity(left: ProjectDirectoryIdentity, right: ProjectDirectoryIdentity): boolean {
    return left.device === right.device && left.inode === right.inode;
}

function parseProject(value: unknown): ProjectIdentity | null {
    const keys = [
        "projectId",
        "checkoutId",
        "kind",
        "projectIdentity",
        "checkoutIdentity",
        "projectRoot",
        "checkoutRoot",
        "currentBranch",
        "detached",
        "remoteRepositoryId"
    ] as const;
    if (!isRecord(value) || !hasExactKeys(value, keys)) return null;
    if (
        (value.kind !== "git" && value.kind !== "directory") ||
        !isValidDirectoryIdentity(value.projectIdentity) ||
        !isValidDirectoryIdentity(value.checkoutIdentity) ||
        !isValidAbsolutePath(value.projectRoot) ||
        !isValidAbsolutePath(value.checkoutRoot) ||
        typeof value.projectId !== "string" ||
        typeof value.checkoutId !== "string" ||
        typeof value.detached !== "boolean" ||
        (value.currentBranch !== null && !isValidBranch(value.currentBranch)) ||
        (value.remoteRepositoryId !== null && !isValidRemoteRepositoryId(value.remoteRepositoryId))
    ) {
        return null;
    }

    const kind = value.kind as ProjectIdentityKind;
    const projectIdentity = value.projectIdentity;
    const checkoutIdentity = value.checkoutIdentity;
    if (value.projectId !== projectIdForIdentity(kind, projectIdentity) || value.checkoutId !== checkoutIdForIdentity(checkoutIdentity)) {
        return null;
    }
    if (kind === "directory") {
        if (
            value.currentBranch !== null ||
            value.detached ||
            value.remoteRepositoryId !== null ||
            value.projectRoot !== value.checkoutRoot ||
            !isSameIdentity(projectIdentity, checkoutIdentity)
        ) {
            return null;
        }
    } else if ((value.detached && value.currentBranch !== null) || (!value.detached && value.currentBranch === null)) {
        return null;
    }

    return {
        projectId: value.projectId,
        checkoutId: value.checkoutId,
        kind,
        projectIdentity,
        checkoutIdentity,
        projectRoot: value.projectRoot,
        checkoutRoot: value.checkoutRoot,
        currentBranch: value.currentBranch,
        detached: value.detached,
        remoteRepositoryId: value.remoteRepositoryId
    };
}

function readSnapshot(file: string): string {
    let descriptor: number | undefined;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SNAPSHOT_BYTES || !isPrivateMode(stat.mode)) {
            throw new ObservedProjectCatalogError("Observed project snapshot is unsafe.");
        }
        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const length = readSync(descriptor, bytes, offset, bytes.length - offset, null);
            if (length === 0) break;
            offset += length;
        }
        if (offset !== stat.size) throw new ObservedProjectCatalogError("Observed project snapshot changed while reading.");
        return bytes.subarray(0, offset).toString("utf8");
    } catch (error) {
        if (error instanceof ObservedProjectCatalogError) throw error;
        throw new ObservedProjectCatalogError("Observed project snapshot could not be read safely.");
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
    }
}

function parseSnapshot(content: string, fileName: string): ProjectIdentity {
    let value: unknown;
    try {
        value = JSON.parse(content) as unknown;
    } catch {
        throw new ObservedProjectCatalogError("Observed project snapshot is malformed.");
    }
    if (!isRecord(value) || !hasExactKeys(value, ["schema", "project"]) || value.schema !== OBSERVED_PROJECT_CATALOG_SCHEMA) {
        throw new ObservedProjectCatalogError("Observed project snapshot is malformed.");
    }
    const project = parseProject(value.project);
    if (project === null || fileName !== `${project.checkoutId}.json`) {
        throw new ObservedProjectCatalogError("Observed project snapshot is invalid.");
    }
    return project;
}

/**
Read only the consumer-owned per-checkout project snapshots. Missing storage is
an unavailable empty catalog; malformed or redirected snapshots fail closed.

`shouldRefreshGitState` decides whether the recorded Git state of each checkout is
refreshed from the checkout on disk. The refresh is a read either way: it
never writes the catalogue, and it only changes what the caller is told
about the branch a checkout is on now.
*/
function readProjectCatalog(options: ObservedProjectCatalogOptions, shouldRefreshGitState: boolean): ObservedProjectCatalogSnapshot {
    const directory = configuredCatalogDirectory(options);
    try {
        const physicalDirectory = existingCatalogDirectory(options);
        if (physicalDirectory === null) {
            return { status: "unavailable", directory, projects: [], reason: "Observed project catalog has not been created." };
        }
        const names: string[] = [];
        const handle = opendirSync(physicalDirectory);
        try {
            for (;;) {
                const entry = handle.readSync();
                if (entry === null) break;
                names.push(entry.name);
                if (names.length > MAX_CATALOG_ENTRIES) {
                    throw new ObservedProjectCatalogError("Observed project catalog exceeds its entry limit.");
                }
            }
        } finally {
            handle.closeSync();
        }
        const projects: ProjectIdentity[] = [];
        names.sort(SNAPSHOT_NAME_COLLATOR.compare);
        for (const name of names) {
            if (!name.endsWith(".json")) continue;
            if (!SNAPSHOT_FILE_PATTERN.test(name) || projects.length >= MAX_CATALOG_FILES) {
                throw new ObservedProjectCatalogError("Observed project catalog contains an unsafe entry.");
            }
            const file = path.join(physicalDirectory, name);
            if (path.dirname(file) !== physicalDirectory || !isPathWithin(physicalDirectory, file)) {
                throw new ObservedProjectCatalogError("Observed project snapshot path is unsafe.");
            }
            const entry = lstatSync(file);
            if (!entry.isFile() || entry.isSymbolicLink()) {
                throw new ObservedProjectCatalogError("Observed project snapshot is unsafe.");
            }
            const project = parseSnapshot(readSnapshot(file), name);
            projects.push(shouldRefreshGitState ? refreshCurrentGitState(project) : project);
        }
        return { status: "valid", directory: physicalDirectory, projects, entryCount: names.length };
    } catch (error) {
        return {
            status: "invalid",
            directory,
            projects: [],
            reason: error instanceof ObservedProjectCatalogError ? error.message : "Observed project catalog is invalid."
        };
    }
}

/**
Read the observed project catalogue with each recorded Git checkout's current
branch refreshed from the checkout itself.

The branch is read from the checkout rather than from the stored snapshot,
so a UI read shows the branch a checkout is on now and not the one it was
on when it was recorded. The refresh stays read-only: it writes nothing,
and the stored snapshots are exactly what they were.
*/
export function readObservedProjectCatalog(options: ObservedProjectCatalogOptions = {}): ObservedProjectCatalogRead {
    const snapshot = readProjectCatalog(options, true);
    return snapshot.status === "valid" ? { status: snapshot.status, directory: snapshot.directory, projects: snapshot.projects } : snapshot;
}

function physicalSelectionRoot(checkoutPath: string): string {
    try {
        const root = resolveExistingPhysicalDirectory(checkoutPath);
        if (!isUserControlledProjectDirectory(root)) {
            throw new ObservedProjectCatalogError("Project selection must be a user-controlled directory.");
        }
        return root;
    } catch (error) {
        if (error instanceof ObservedProjectCatalogError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
            throw new ObservedProjectCatalogError("Project selection must be a directory.");
        }
        throw new ObservedProjectCatalogError("Project selection is unavailable.");
    }
}

function isRecordedCheckoutIdentityCurrent(project: ProjectIdentity): boolean {
    try {
        const entry = lstatSync(project.checkoutRoot);
        if (
            !entry.isDirectory() ||
            entry.isSymbolicLink() ||
            realpathSync(project.checkoutRoot) !== project.checkoutRoot ||
            !isUserControlledProjectDirectory(project.checkoutRoot) ||
            !isUserControlledProjectDirectory(project.projectRoot)
        ) {
            return false;
        }
        return isSameIdentity(physicalProjectDirectoryIdentity(project.checkoutRoot), project.checkoutIdentity);
    } catch {
        return false;
    }
}

function refreshCurrentGitState(project: ProjectIdentity): ProjectIdentity {
    if (project.kind !== "git" || !isRecordedCheckoutIdentityCurrent(project)) return project;
    try {
        const current = identifyProject(project.checkoutRoot);
        if (
            current.kind !== "git" ||
            current.projectId !== project.projectId ||
            current.checkoutId !== project.checkoutId ||
            !isSameIdentity(current.projectIdentity, project.projectIdentity) ||
            !isSameIdentity(current.checkoutIdentity, project.checkoutIdentity)
        ) {
            return project;
        }
        return { ...project, currentBranch: current.currentBranch, detached: current.detached, remoteRepositoryId: current.remoteRepositoryId };
    } catch {
        return project;
    }
}

function isRecordedDirectoryIdentityCurrent(project: ProjectIdentity): boolean {
    return project.kind === "directory" && isRecordedCheckoutIdentityCurrent(project);
}

function containingObservedDirectory(selection: string, projects: readonly ProjectIdentity[]): ProjectIdentity | null {
    let containing: ProjectIdentity | null = null;
    for (const project of projects) {
        if (
            project.kind === "directory" &&
            isRecordedDirectoryIdentityCurrent(project) &&
            isPathWithin(project.projectRoot, selection) &&
            (!containing || project.projectRoot.length > containing.projectRoot.length)
        ) {
            containing = project;
        }
    }
    if (containing !== null) {
        const boundary = nearestRepositoryBoundary(selection);
        if (boundary.status !== "absent" && isPathWithin(containing.projectRoot, boundary.root)) return null;
    }
    return containing;
}

/**
Resolve a selected path through observed non-Git projects unless a separate
Git boundary exists at or within that project. A broader Git checkout must
not rewrite the existing non-Git selection. This is read-only and never
enrolls a checkout.

The catalogue is read as it was recorded, without refreshing Git state. A
resolver's answer depends on two things only: which recorded non-Git
project contains the selection, whether that checkout still has the recorded
physical identity, and whether a nested independent Git boundary supersedes it. The branch a recorded
checkout is on is not an input to either, so refreshing every recorded
checkout's Git state would read the whole catalogue's Git metadata to
resolve one selected path.

That cost is not free to pay here: this resolver runs on the Runtime's
telemetry and Commands paths, once per attributed request. The refreshing
read stays where a reader wants the current branch -- the UI read -- and
this one reads what was recorded.
*/
export function resolveProjectIdentity(checkoutPath: string, options: ObservedProjectCatalogOptions = {}): ProjectIdentity {
    return resolveProjectIdentities([checkoutPath], options)[0]!;
}

/**
Resolve one bounded set of local selections against the same recorded
catalogue snapshot. No branch refresh of unrelated checkouts, no enrollment.
*/
export function resolveProjectIdentities(checkoutPaths: readonly string[], options: ObservedProjectCatalogOptions = {}): readonly ProjectIdentity[] {
    if (checkoutPaths.length > MAX_PROJECT_RESOLUTION_PATHS) throw new ObservedProjectCatalogError("Project selection exceeds its resolution limit.");
    const catalog = readProjectCatalog(options, false);
    if (catalog.status === "invalid") throw new ObservedProjectCatalogError(catalog.reason);
    const projects = catalog.status === "valid" ? catalog.projects : [];
    return checkoutPaths.map((checkoutPath) => resolveProjectFromCatalog(checkoutPath, projects));
}

/**
Resolve a selected path against an already read observation snapshot, without
re-reading the catalogue or recording a new observation.
*/
export function resolveProjectFromCatalog(checkoutPath: string, projects: readonly ProjectIdentity[]): ProjectIdentity {
    const selection = physicalSelectionRoot(checkoutPath);
    return containingObservedDirectory(selection, projects) ?? identifyProject(selection);
}

function ensureSnapshotPath(directory: string, checkoutId: string): string {
    const file = path.join(directory, `${checkoutId}.json`);
    if (!SNAPSHOT_FILE_PATTERN.test(path.basename(file)) || path.dirname(file) !== directory || !isPathWithin(directory, file)) {
        throw new ObservedProjectCatalogError("Observed project snapshot path is unsafe.");
    }
    return file;
}

function assertWritableSnapshotPath(file: string): void {
    try {
        const entry = lstatSync(file);
        if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || !isPrivateMode(entry.mode)) {
            throw new ObservedProjectCatalogError("Observed project snapshot is unsafe.");
        }
    } catch (error) {
        if (isNotFound(error)) return;
        if (error instanceof ObservedProjectCatalogError) throw error;
        throw new ObservedProjectCatalogError("Observed project snapshot could not be inspected safely.");
    }
}

/**
The deferred local adapter supplies its originally admitted physical selection,
not a model-provided project selector. Recheck against the canonical resolver
inside the write owner, before publishing the observation. The expected
identity is not permission to select a different directory.
*/
function assertExpectedObservation(
    checkoutPath: string,
    project: ProjectIdentity,
    catalog: ObservedProjectCatalogRead,
    admission: ProjectObservationAdmission | undefined
): void {
    const expected = admission?.expectedSelection;
    if (!expected) return;
    const selection = physicalSelectionRoot(checkoutPath);
    const current = (catalog.status === "valid" ? containingObservedDirectory(selection, catalog.projects) : null) ?? identifyProject(selection);
    if (
        selection !== expected.directory ||
        !isSameIdentity(physicalProjectDirectoryIdentity(selection), expected.identity) ||
        current.projectId !== expected.project.projectId ||
        current.checkoutId !== expected.project.checkoutId ||
        current.projectRoot !== expected.project.projectRoot ||
        current.checkoutRoot !== expected.project.checkoutRoot ||
        project.projectId !== current.projectId ||
        project.checkoutId !== current.checkoutId ||
        project.projectRoot !== current.projectRoot ||
        project.checkoutRoot !== current.checkoutRoot ||
        !isRecordedCheckoutIdentityCurrent(current) ||
        !isSameIdentity(physicalProjectDirectoryIdentity(current.projectRoot), current.projectIdentity)
    ) {
        throw new ObservedProjectCatalogError("The admitted physical project selection changed before observation.");
    }
}

function resolveObservation(
    checkoutPath: string,
    catalog: ObservedProjectCatalogRead,
    admission: ProjectObservationAdmission | undefined
): { project: ProjectIdentity; containing: boolean } {
    if (catalog.status === "invalid") throw new ObservedProjectCatalogError(catalog.reason);
    const selection = physicalSelectionRoot(checkoutPath);
    const containing = catalog.status === "valid" ? containingObservedDirectory(selection, catalog.projects) : null;
    const project = containing ?? identifyProject(selection);
    if (!isUserControlledProjectDirectory(project.checkoutRoot) || !isUserControlledProjectDirectory(project.projectRoot)) {
        throw new ObservedProjectCatalogError("Project roots must be user-controlled directories.");
    }
    if (admission && !admission.isCanonicalProjectRootAdmissible(project.projectRoot)) {
        throw new ObservedProjectCatalogError("Canonical project root is not admissible.");
    }
    assertExpectedObservation(checkoutPath, project, catalog, admission);
    return { project, containing: containing !== null };
}

function assertObservationLease(directory: string, identity: ProjectDirectoryIdentity): void {
    const current = lstatSync(directory);
    if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        !isPrivateMode(current.mode) ||
        !isSameIdentity(physicalProjectDirectoryIdentity(directory), identity) ||
        assertPrivateDirectory(directory) !== directory
    ) {
        throw new ObservedProjectCatalogError("Observed project catalog directory changed during its write.");
    }
}

/**
Record one observed checkout under the catalog directory's existing inode
lease. A nested selection may reuse a previously recorded non-Git project,
unless an independent Git boundary exists. Another writer must retry
outside the lease; no observation is published on a busy refusal.
*/
export function recordProjectObservation(
    checkoutPath: string,
    options: ObservedProjectCatalogOptions = {},
    admission?: ProjectObservationAdmission
): ProjectObservationWrite {
    let directory = existingCatalogDirectory(options);
    if (directory === null) {
        // Do not create storage for an inadmissible first selection. Existing
        // catalogs need only one authoritative scan, inside their lease.
        resolveObservation(
            checkoutPath,
            {
                status: "unavailable",
                directory: configuredCatalogDirectory(options),
                projects: [],
                reason: "Observed project catalog has not been created."
            },
            admission
        );
        directory = ensureCatalogDirectory(options);
    }
    const identity = physicalProjectDirectoryIdentity(directory);
    const lease = tryAcquireDirectoryLease(directory, "exclusive");
    if (lease === null) throw new ObservedProjectCatalogBusyError();
    try {
        assertObservationLease(directory, identity);
        const catalog = readProjectCatalog(options, false);
        if (catalog.status !== "valid" || catalog.directory !== directory) {
            throw new ObservedProjectCatalogError(
                catalog.status === "invalid" ? catalog.reason : "Observed project catalog directory changed during its write."
            );
        }
        const { project, containing } = resolveObservation(checkoutPath, catalog, admission);
        assertObservationLease(directory, identity);
        const file = ensureSnapshotPath(directory, project.checkoutId);
        if (containing) return { catalogPath: file, project, changed: false };
        assertWritableSnapshotPath(file);
        const current = catalog.projects.find((entry) => entry.checkoutId === project.checkoutId);
        if (current !== undefined && JSON.stringify(current) === JSON.stringify(project)) {
            return { catalogPath: file, project: current, changed: false };
        }
        if (current === undefined && (catalog.projects.length >= MAX_CATALOG_FILES || catalog.entryCount >= MAX_CATALOG_ENTRIES)) {
            throw new ObservedProjectCatalogError("Observed project catalog has reached its capacity.");
        }
        const snapshot = `${JSON.stringify({ schema: OBSERVED_PROJECT_CATALOG_SCHEMA, project }, null, 2)}\n`;
        if (Buffer.byteLength(snapshot, "utf8") > MAX_SNAPSHOT_BYTES) {
            throw new ObservedProjectCatalogError("Observed project snapshot exceeds its size limit.");
        }
        assertExpectedObservation(checkoutPath, project, catalog, admission);
        assertObservationLease(directory, identity);
        try {
            atomicWriteSync(file, snapshot, { mode: 0o600 });
            const written = parseSnapshot(readSnapshot(file), path.basename(file));
            return { catalogPath: file, project: written, changed: true };
        } catch (error) {
            if (error instanceof ObservedProjectCatalogError) throw error;
            throw new ObservedProjectCatalogError("Observed project snapshot could not be recorded safely.");
        }
    } finally {
        closeSync(lease);
    }
}
