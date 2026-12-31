/**
Profile the cost of one workspace input observation.

    node scripts/observation-profile.ts [--workspace=<dir>] [--synthetic=<entries>] [--command=<id>] [--json]

The observation is what makes a command's freshness provable, and its cost is
what decides whether the proof is affordable. The probe traverses every
covered input before it hashes anything, so the dominant subtree of a
checkout decides the whole cost. This measures that cost instead of
guessing it: cold and warm, in the command lane and in the goal lane, with
the entries attributed to the bounded input classes the probe reports
(source, dependencies, version control, cache).

A cold measurement runs against an empty revision cache -- what a freshly
started observer pays -- and a warm measurement reuses the cache the cold
measurement filled. Both lanes are measured because they carry different
budgets: the command lane may inspect fewer entries and bytes than the goal
lane, so a checkout that fits one does not fit the other.

`--command` measures the coverage a catalogued command actually observes,
next to the same workspace observed without a coverage descriptor. The
difference between the two is what a command's own exclusions are worth.

The installed dependency closure is measured alongside: it is the set of
packages the checkout's own packages can actually load, resolved through the
installed tree. Its share of the observed dependency bytes says how much of
the covered dependency subtree a command-specific coverage would have to
keep, and how much it could leave out.
*/
import { type Dirent, lstatSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { observeCommandWorkspaceRevision } from "../runtime/src/mcp/command-input-revision.ts";
import { commandInputCoverage, parseCommandCatalogueText } from "../runtime/src/mcp/commands-catalogue.ts";
import { installedDependencyClosure } from "../runtime/src/mcp/dependency-closure.ts";
import { declaredDependencies, discoverWorkspacePackages, type WorkspacePackage } from "../runtime/src/mcp/workspace-packages.ts";

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "..");

interface ObservationSummary {
    readonly revision: string | null;
    readonly failure?: string;
    readonly entriesInspected: number;
    readonly bytesProcessed: number;
    readonly elapsedMs: number;
    readonly cacheHits: number;
    readonly cacheMisses: number;
    readonly directoryListingsReused: number;
    readonly contentIdentityHits: number;
    readonly entriesByInputClass: Readonly<Record<string, number>>;
    readonly bytesByInputClass: Readonly<Record<string, number>>;
}

interface LaneMeasurement {
    readonly lane: "command" | "goal";
    readonly cold: ObservationSummary;
    readonly warm: ObservationSummary;
}

interface CoverageMeasurement {
    readonly label: string;
    readonly lanes: readonly LaneMeasurement[];
    readonly steadyState?: ObservationSummary;
}

/**
The installed dependency closure of a checkout, measured.
*/
interface UnreachedPackage {
    readonly name: string;
    readonly version: string | null;
    readonly bytes: number;
    readonly files: number;
    /**
    The version the closure does reach for the same package, when it
    reaches one.
    */
    readonly reachedVersion: string | null;
    /**
    Whether a reachable package declares this name at all.
    */
    readonly declared: boolean;
    /**
    Whether the lockfile names this package.
    */
    readonly inLockfile: boolean;
}

interface DirectoryWeight {
    readonly path: string;
    readonly bytes: number;
    readonly files: number;
}

interface ClosureMeasurement {
    readonly packages: number;
    readonly files: number;
    readonly bytes: number;
    readonly nodeModulesBytes: number;
    readonly nodeModulesFiles: number;
    readonly workspaceBytes: number;
    readonly workspaceFiles: number;
    readonly complete: boolean;
    readonly truncated: boolean;
    readonly unresolved: number;
    /**
    The installed store packages the closure does not reach.
    */
    readonly unreached: readonly UnreachedPackage[];
    /**
    How long the closure took to resolve, in milliseconds.
    */
    readonly elapsedMs: number;
    /**
    Where the source class's bytes live.
    */
    readonly sourceWeights: readonly DirectoryWeight[];
    /**
    The closure of each of the workspace's own packages.
    */
    readonly byPackage: readonly {
        readonly directory: string;
        readonly name: string | null;
        readonly packages: number;
        readonly nodeModulesBytes: number;
        readonly workspaceBytes: number;
    }[];
}

function readOption(name: string): string | null {
    const inline = process.argv.find((argument) => argument.startsWith(`${name}=`));
    if (inline !== undefined) return inline.slice(name.length + 1);
    const index = process.argv.indexOf(name);
    if (index === -1) return null;
    return process.argv[index + 1] ?? null;
}

/**
A temporary directory under the physical temporary directory. The observer
resolves the state it keeps physically, and a path reached through a link
would cost it its revision cache -- and with it every warm measurement.
*/
function physicalTemporaryDirectory(prefix: string): string {
    const physicalTemporary = realpathSync(tmpdir());
    return mkdtempDisposableSync(path.join(physicalTemporary, prefix)).path;
}

/**
A checkout with the shape a real one has: most of its entries are installed
dependencies, and the rest is source, version control and cache.
*/
function syntheticCheckout(entries: number): string {
    const root = physicalTemporaryDirectory("autodev-observation-fixture-");
    const groups = [
        { directory: "src", share: 0.35 },
        { directory: "node_modules", share: 0.5 },
        { directory: ".git", share: 0.1 },
        { directory: ".cache", share: 0.05 }
    ];
    let created = 0;
    for (const group of groups) {
        const count = Math.max(0, Math.round(entries * group.share));
        const directory = path.join(root, group.directory);
        mkdirSync(directory, { recursive: true });
        for (let index = 0; index < count; index++) {
            writeFileSync(path.join(directory, `entry-${index}.txt`), `entry ${index}\n`);
            created++;
        }
    }
    if (created < entries) {
        const directory = path.join(root, "src");
        for (let index = created; index < entries; index++) {
            writeFileSync(path.join(directory, `entry-${index}.txt`), `entry ${index}\n`);
        }
    }
    return root;
}

function summarize(observation: Awaited<ReturnType<typeof observeCommandWorkspaceRevision>>): ObservationSummary {
    const diagnostics = observation.diagnostics;
    return {
        revision: observation.revision,
        ...(observation.failure !== undefined && {
            failure: observation.stoppedAt ? `${observation.failure} at ${observation.stoppedAt}` : observation.failure
        }),
        entriesInspected: diagnostics?.entriesInspected ?? 0,
        bytesProcessed: diagnostics?.bytesProcessed ?? 0,
        elapsedMs: diagnostics?.elapsedMs ?? 0,
        cacheHits: diagnostics?.cacheHits ?? 0,
        cacheMisses: diagnostics?.cacheMisses ?? 0,
        directoryListingsReused: diagnostics?.directoryListingsReused ?? 0,
        contentIdentityHits: diagnostics?.contentIdentityHits ?? 0,
        entriesByInputClass: diagnostics?.entriesByInputClass ?? {},
        bytesByInputClass: diagnostics?.bytesByInputClass ?? {}
    };
}

type Coverage = Parameters<typeof observeCommandWorkspaceRevision>[3];

/**
The steady state of the command lane: the observation a running host makes
once the workspace's digests are known.

The lanes share one revision cache, so a goal observation -- which carries
the larger byte budget -- leaves behind the digests the command lane would
otherwise have to compute within its own, smaller one. This measures what a
command observation costs in that state, which is what the host pays per
command once the workspace is warm.
*/
async function measureSteadyState(coverage: Coverage): Promise<ObservationSummary> {
    process.env.AUTODEV_HOME = physicalTemporaryDirectory("autodev-observation-profile-");
    await observeCommandWorkspaceRevision(workspace, undefined, true, coverage);
    return summarize(await observeCommandWorkspaceRevision(workspace, undefined, false, coverage));
}

async function measure(lane: "command" | "goal", coverage: Coverage): Promise<LaneMeasurement> {
    // Every measurement starts from an empty revision cache. A cold number
    // that was warm because an earlier measurement filled the cache would
    // describe the state of that cache, not the cost of a cold observation.
    process.env.AUTODEV_HOME = physicalTemporaryDirectory("autodev-observation-profile-");
    const cold = await observeCommandWorkspaceRevision(workspace, undefined, lane === "goal", coverage);
    const warm = await observeCommandWorkspaceRevision(workspace, undefined, lane === "goal", coverage);
    return { lane, cold: summarize(cold), warm: summarize(warm) };
}

/**
Both lanes of one coverage, measured one after the other: their budgets
differ, and two concurrent observations would make both timings describe the
same machine load rather than the cost of one observation.
*/
function measureLanes(coverage: Coverage): Promise<LaneMeasurement[]> {
    return Array.fromAsync(["command", "goal"] as const, (lane) => measure(lane, coverage));
}

/**
The coverage a catalogued command observes, as the catalogue declares it.
*/
function catalogueCoverage(commandId: string): { label: string; coverage: Coverage } {
    const catalogue = parseCommandCatalogueText(readFileSync(path.join(REPOSITORY_ROOT, "config", "commands.json"), "utf8"));
    const profiles = Object.entries(catalogue.profiles ?? {});
    const found =
        catalogue.commands[commandId] === undefined
            ? profiles
                  .map(([profile, commands]) => ({ definition: commands[commandId], origin: `profile ${profile}` }))
                  .find((entry) => entry.definition !== undefined)
            : { definition: catalogue.commands[commandId], origin: "catalogue" };
    if (!found?.definition) throw new Error(`The catalogue has no command "${commandId}".`);
    const coverage = commandInputCoverage(found.definition, [], []);
    return {
        label: `command ${commandId} of the ${found.origin} (excluded=${coverage?.excluded.length ?? 0}, isolated=${coverage?.excluded.filter((entry) => entry.kind === "isolated").length ?? 0})`,
        coverage
    };
}

/**
The bytes and files one directory holds. Only the sizes are read: the
closure's weight is what the profiler reports, not a digest of it.
*/
function directoryWeight(directory: string): { readonly bytes: number; readonly files: number } {
    let bytes = 0;
    let files = 0;
    const walk = (current: string): void => {
        let entries: Dirent[];
        try {
            entries = readdirSync(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            try {
                const stat = lstatSync(full);
                if (stat.isDirectory()) walk(full);
                else {
                    bytes += stat.size;
                    files += 1;
                }
            } catch {
                // A file the profiler cannot read contributes nothing; it is
                // the probe's job to report what it could read.
            }
        }
    };
    walk(directory);
    return { bytes, files };
}

/**
The installed dependency closure of a checkout, and of each of its own
packages, measured against the installed tree.
*/
function measureClosure(workspace: string, excludedPaths: readonly string[] = []): ClosureMeasurement | null {
    let packages;
    try {
        packages = discoverWorkspacePackages(workspace);
    } catch {
        // A workspace this module cannot read has no closure to measure.
        return null;
    }
    const startedAt = performance.now();
    const closure = installedDependencyClosure(workspace, { entries: packages });
    const elapsedMs = Math.round(performance.now() - startedAt);
    const weights = new Map<string, { readonly bytes: number; readonly files: number }>();
    let bytes = 0;
    let files = 0;
    let nodeModulesBytes = 0;
    let nodeModulesFiles = 0;
    let workspaceBytes = 0;
    let workspaceFiles = 0;
    for (const dependency of closure.dependencies) {
        const weight = directoryWeight(dependency.directory);
        weights.set(dependency.directory, weight);
        bytes += weight.bytes;
        files += weight.files;
        if (dependency.directory.split(path.sep).includes("node_modules")) {
            nodeModulesBytes += weight.bytes;
            nodeModulesFiles += weight.files;
        } else {
            workspaceBytes += weight.bytes;
            workspaceFiles += weight.files;
        }
    }
    const reachedVersions = new Map(closure.dependencies.map((dependency) => [dependency.name, dependency.version]));
    const declaredNames = declaredNamesOf(
        packages,
        closure.dependencies.map((dependency) => dependency.directory)
    );
    const lockfile = (() => {
        try {
            return readFileSync(path.join(workspace, "pnpm-lock.yaml"), "utf8");
        } catch {
            return "";
        }
    })();
    const unreached = unreachedStorePackages(
        workspace,
        new Set(closure.dependencies.map((dependency) => dependency.directory)),
        reachedVersions,
        declaredNames,
        lockfile
    );
    const sourceWeights = measureSourceWeights(workspace, excludedPaths);
    const byPackage = packages.map((entry) => {
        const own = installedDependencyClosure(workspace, { entries: [entry] });
        let packageDependencyBytes = 0;
        let packageWorkspaceBytes = 0;
        for (const dependency of own.dependencies) {
            const weight = weights.get(dependency.directory)?.bytes ?? 0;
            if (dependency.directory.split(path.sep).includes("node_modules")) packageDependencyBytes += weight;
            else packageWorkspaceBytes += weight;
        }
        return {
            directory: entry.directory,
            name: entry.name,
            packages: own.dependencies.length,
            nodeModulesBytes: packageDependencyBytes,
            workspaceBytes: packageWorkspaceBytes
        };
    });
    return {
        packages: closure.dependencies.length,
        files,
        bytes,
        nodeModulesBytes,
        nodeModulesFiles,
        workspaceBytes,
        workspaceFiles,
        complete: closure.complete,
        truncated: closure.truncated,
        unresolved: closure.unresolved.length,
        unreached,
        elapsedMs,
        sourceWeights,
        byPackage
    };
}

function describe(workspace: string, measurement: CoverageMeasurement): string {
    const lines = [`target: ${workspace}`, `coverage: ${measurement.label}`];
    for (const lane of measurement.lanes) {
        const classes = Object.entries(lane.cold.entriesByInputClass)
            .map(([name, count]) => `${name}=${count}`)
            .join(",");
        const classBytes = Object.entries(lane.cold.bytesByInputClass)
            .map(([name, count]) => `${name}=${count}`)
            .join(",");
        lines.push(
            `lane: ${lane.lane}`,
            `  cold: entries=${lane.cold.entriesInspected} bytes=${lane.cold.bytesProcessed} elapsed=${lane.cold.elapsedMs}ms classes={${classes}} classBytes={${classBytes}}`,
            `  warm: entries=${lane.warm.entriesInspected} bytes=${lane.warm.bytesProcessed} elapsed=${lane.warm.elapsedMs}ms cacheHits=${lane.warm.cacheHits} listingsReused=${lane.warm.directoryListingsReused}`,
            ...(lane.cold.failure ? [`  failure: ${lane.cold.failure}`] : [])
        );
    }
    if (measurement.steadyState) {
        const steady = measurement.steadyState;
        lines.push(
            "lane: command after a goal observation",
            `  entries=${steady.entriesInspected} bytes=${steady.bytesProcessed} elapsed=${steady.elapsedMs}ms cacheHits=${steady.cacheHits}`,
            ...(steady.failure ? [`  failure: ${steady.failure}`] : [])
        );
    }
    return lines.join("\n");
}

/**
The packages the installed store holds that the closure does not reach.

The store is not pruned by every install, so it can keep a package nothing
declares. Such a package is installed and its bytes are observed, but no
command can load it, so a coverage derived from the closure would leave it
out.
*/
function listDirectory(directory: string): readonly Dirent[] {
    try {
        return readdirSync(directory, { withFileTypes: true });
    } catch {
        return [];
    }
}

/**
The directories one store entry offers as packages: a scoped directory
holds one package per scope, an unscoped one is the package itself.
*/
function storePackageDirectories(modules: string, candidate: Dirent): readonly string[] {
    if (!candidate.name.startsWith("@")) return [path.join(modules, candidate.name)];
    return listDirectory(path.join(modules, candidate.name)).map((entry) => path.join(modules, candidate.name, entry.name));
}

/**
The name one installed package declares.
*/
function installedPackageName(directory: string): string | null {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
        const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        return typeof record.name === "string" ? record.name : null;
    } catch {
        return null;
    }
}

/**
The version one installed package declares.
*/
function installedVersion(directory: string): string | null {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
        const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        return typeof record.version === "string" ? record.version : null;
    } catch {
        return null;
    }
}

/**
The weight of one installed package the closure does not reach, together
with what the checkout says about it: the version the closure does reach
for the same name, whether any reachable package declares that name, and
whether the lockfile names it.
*/
function unreachedPackage(
    directory: string,
    displayName: string,
    reached: ReadonlySet<string>,
    reachedVersions: ReadonlyMap<string, string | null>,
    declaredNames: ReadonlySet<string>,
    lockfile: string
): UnreachedPackage | null {
    let physical: string;
    try {
        physical = realpathSync(directory);
    } catch {
        return null;
    }
    if (reached.has(physical)) return null;
    const weight = directoryWeight(physical);
    if (weight.files === 0) return null;
    const name = displayName + "/" + path.basename(physical);
    const packageName = installedPackageName(physical) ?? name;
    return {
        name,
        version: installedVersion(physical),
        bytes: weight.bytes,
        files: weight.files,
        reachedVersion: reachedVersions.get(packageName) ?? null,
        declared: declaredNames.has(packageName),
        inLockfile: lockfile.includes(packageName)
    };
}

function unreachedStorePackages(
    workspace: string,
    reached: ReadonlySet<string>,
    reachedVersions: ReadonlyMap<string, string | null>,
    declaredNames: ReadonlySet<string>,
    lockfile: string
): readonly UnreachedPackage[] {
    const store = path.join(workspace, "node_modules", ".pnpm");
    const unreached: UnreachedPackage[] = [];
    for (const storeEntry of listDirectory(store)) {
        if (!storeEntry.isDirectory()) continue;
        const modules = path.join(store, storeEntry.name, "node_modules");
        for (const candidate of listDirectory(modules)) {
            for (const directory of storePackageDirectories(modules, candidate)) {
                const found = unreachedPackage(directory, candidate.name, reached, reachedVersions, declaredNames, lockfile);
                if (found) unreached.push(found);
            }
        }
    }
    return unreached.sort((left, right) => right.bytes - left.bytes);
}

/**
The names the reachable packages declare. A package nothing declares is
one the checkout installs and no command can load.
*/
function declaredNamesOf(packages: readonly WorkspacePackage[], directories: readonly string[]): ReadonlySet<string> {
    const names = new Set<string>();
    for (const entry of packages) {
        for (const dependency of entry.dependencies) names.add(dependency.name);
    }
    for (const directory of directories) {
        try {
            const parsed: unknown = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
            for (const dependency of declaredDependencies(parsed)) names.add(dependency.name);
        } catch {
            // A manifest the profiler cannot read declares nothing here.
        }
    }
    return names;
}

/**
Where the source class's bytes live: the workspace's own directories, with
the installed tree, the version-control tree and the coverage's own
excluded entries left out because the closure and the lanes report them.
*/
function measureSourceWeights(workspace: string, excludedPaths: readonly string[]): readonly DirectoryWeight[] {
    const totals = new Map<string, { bytes: number; files: number }>();
    const walk = (current: string, depth: number): void => {
        for (const entry of listDirectory(current)) {
            const full = path.join(current, entry.name);
            let stat;
            try {
                stat = lstatSync(full);
            } catch {
                continue;
            }
            if (stat.isDirectory()) {
                if (entry.name === "node_modules" || entry.name === ".git") continue;
                if (depth === 0 && excludedPaths.includes(entry.name)) continue;
                walk(full, depth + 1);
                continue;
            }
            const segments = path.relative(workspace, full).split(path.sep);
            const keys = new Set<string>();
            for (const length of [1, 2]) {
                const key = segments.slice(0, length).join("/");
                if (key.length > 0) keys.add(key);
            }
            for (const key of keys) {
                const total = totals.get(key) ?? { bytes: 0, files: 0 };
                total.bytes += stat.size;
                total.files += 1;
                totals.set(key, total);
            }
        }
    };
    walk(workspace, 0);
    return Array.from(totals, ([key, total]) => ({ path: key, bytes: total.bytes, files: total.files })).sort(
        (left, right) => right.bytes - left.bytes
    );
}

/**
The dependency class one measurement observed: the bytes the probe attributed
to installed dependencies.

The goal lane is the one that completes a coverage; the command lane stops
at its byte budget, so the dependency bytes it reports are a prefix of the
class rather than the class. The whole-workspace coverage exceeds its entry
budget and reports none at all.
*/
function observedDependencyClass(measurements: readonly CoverageMeasurement[]): number {
    for (const measurement of measurements) {
        const lanes = [...measurement.lanes].sort((left, right) => Number(right.lane === "goal") - Number(left.lane === "goal"));
        for (const lane of lanes) {
            // A pass that stopped at a budget measured a prefix of the
            // class, not the class.
            if (lane.cold.failure !== undefined) continue;
            const bytes = lane.cold.bytesByInputClass.dependencies ?? 0;
            if (bytes > 0) return bytes;
        }
    }
    return 0;
}

/**
The closure, measured against the dependency class the observation found.
*/
function describeClosure(measurement: ClosureMeasurement, dependencyClassBytes: number): string {
    const lines = [
        `closure: packages=${measurement.packages} files=${measurement.files} complete=${measurement.complete} truncated=${measurement.truncated} unresolved=${measurement.unresolved} resolvedIn=${measurement.elapsedMs}ms`,
        `  node_modules: bytes=${measurement.nodeModulesBytes} files=${measurement.nodeModulesFiles}`,
        `  workspace packages: bytes=${measurement.workspaceBytes} files=${measurement.workspaceFiles}`
    ];
    if (dependencyClassBytes > 0) {
        const covered = measurement.nodeModulesBytes;
        const outside = dependencyClassBytes - covered;
        const share = (covered / dependencyClassBytes) * 100;
        lines.push(
            `  dependency class: bytes=${dependencyClassBytes}`,
            `  closure keeps ${covered} bytes (${share.toFixed(1)}%) of the dependency class; ${outside} bytes (${(100 - share).toFixed(1)}%) lie outside it`
        );
    }
    if (measurement.unreached.length > 0) {
        const bytes = measurement.unreached.reduce((total, entry) => total + entry.bytes, 0);
        lines.push(`  unreached store packages: ${measurement.unreached.length}, bytes=${bytes}`);
        for (const entry of measurement.unreached.slice(0, 12)) {
            lines.push(
                `    ${entry.name}@${entry.version ?? "unknown"}: bytes=${entry.bytes} files=${entry.files} reached=${entry.reachedVersion ?? "none"} declared=${entry.declared} inLockfile=${entry.inLockfile}`
            );
        }
    }
    if (measurement.sourceWeights.length > 0) {
        lines.push(`  source directories:`);
        for (const entry of measurement.sourceWeights.slice(0, 12)) {
            lines.push(`    ${entry.path}: bytes=${entry.bytes} files=${entry.files}`);
        }
    }
    for (const entry of measurement.byPackage) {
        lines.push(
            `  package ${entry.directory} (${entry.name ?? "unnamed"}): packages=${entry.packages} nodeModulesBytes=${entry.nodeModulesBytes} workspaceBytes=${entry.workspaceBytes}`
        );
    }
    return lines.join("\n");
}

const synthetic = readOption("--synthetic");
const requested = readOption("--workspace");
const commandId = readOption("--command");
const json = process.argv.includes("--json");
const selected = requested ?? (synthetic === null ? REPOSITORY_ROOT : syntheticCheckout(Number(synthetic)));
const workspace = realpathSync(path.resolve(selected));
const coverages: CoverageMeasurement[] = [
    {
        label: "whole workspace (no coverage descriptor)",
        lanes: await measureLanes(undefined)
    }
];
const excludedPaths: string[] = [];
if (commandId !== null) {
    const catalogued = catalogueCoverage(commandId);
    const excluded = catalogued.coverage?.excluded ?? [];
    for (const entry of excluded) excludedPaths.push(entry.path);
    coverages.push({
        label: catalogued.label,
        lanes: await measureLanes(catalogued.coverage),
        steadyState: await measureSteadyState(catalogued.coverage)
    });
}
const closure = measureClosure(workspace, excludedPaths);

if (json) {
    const report: Record<string, unknown> = { workspace, coverages };
    if (closure) report.closure = closure;
    process.stdout.write(`${JSON.stringify(report, undefined, 2)}\n`);
} else {
    for (const measurement of coverages) {
        process.stdout.write(`${describe(workspace, measurement)}\n\n`);
    }
    if (closure) {
        process.stdout.write(`${describeClosure(closure, observedDependencyClass(coverages))}\n`);
    }
}
