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

`--command` measures the coverage an approved command actually observes,
next to the same workspace observed without a coverage descriptor. The
difference between the two is what a command's own exclusions are worth.
*/
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { commandInputCoverage, observeCommandWorkspaceRevision } from "../runtime/src/mcp/command-input-revision.ts";
import { parseCommandCatalogueText } from "../runtime/src/mcp/commands-catalogue.ts";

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
        ...(observation.failure !== undefined && { failure: observation.failure }),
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
The coverage an approved command observes, as the catalogue declares it.
*/
function approvedCoverage(commandId: string): { label: string; coverage: Coverage } {
    const catalogue = parseCommandCatalogueText(readFileSync(path.join(REPOSITORY_ROOT, "config", "commands.json"), "utf8"));
    const profiles = Object.entries(catalogue.profiles ?? {});
    const found =
        catalogue.commands[commandId] === undefined
            ? profiles
                  .map(([profile, commands]) => ({ definition: commands[commandId], origin: `profile ${profile}` }))
                  .find((entry) => entry.definition !== undefined)
            : { definition: catalogue.commands[commandId], origin: "catalogue" };
    if (!found?.definition) throw new Error(`The approved catalogue has no command "${commandId}".`);
    const coverage = commandInputCoverage(found.definition, [], []);
    return {
        label: `command ${commandId} of the ${found.origin} (excluded=${coverage?.excluded.length ?? 0}, isolated=${coverage?.excluded.filter((entry) => entry.kind === "isolated").length ?? 0})`,
        coverage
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
if (commandId !== null) {
    const approved = approvedCoverage(commandId);
    coverages.push({
        label: approved.label,
        lanes: await measureLanes(approved.coverage),
        steadyState: await measureSteadyState(approved.coverage)
    });
}

if (json) {
    process.stdout.write(`${JSON.stringify({ workspace, coverages }, undefined, 2)}\n`);
} else {
    for (const measurement of coverages) {
        process.stdout.write(`${describe(workspace, measurement)}\n\n`);
    }
}
