/**
The `playtest` section of a workspace's `autodev.jsonc`: every hand-authored
Playtesting manifest, inline.

`config` is what a batch runs (adapter, scenarios, policies, budget, analysis
plan); `binding` names the game's own functions and schemas; `observation` is
the player-visible contract; `rubric` is the game's metric registry;
`benchmark` and `conformance` are optional. Adapter code is not here: it lives
in the repository's normal source tree, named by `binding.entry`.

Each sub-section is validated by the Playtesting validator that owns it, so a
section that parses is structurally a usable integration. Checks that need
more than one sub-section or the operator approval (digest cross-references,
the rubric's expansion against its workspace) belong to `autodev playtest
check` and the approved-config loader, which report them individually.
*/
import { type PlaytestAdapterBinding, resolvePlaytestAdapterBinding } from "../playtesting/adapter-binding.ts";
import { assertPlaytestObservationContract, type PlaytestBenchmark, type PlaytestObservationContract } from "../playtesting/artifacts.ts";
import { assertPlaytestBenchmark } from "../playtesting/benchmark.ts";
import { assertPlaytestGameConfig, type PlaytestGameConfig } from "../playtesting/config.ts";
import { isRecord } from "../shared/object-guards.ts";

export interface WorkspacePlaytestSection {
    readonly config: PlaytestGameConfig;
    readonly binding: PlaytestAdapterBinding;
    readonly observation: PlaytestObservationContract;
    /**
  The metric registry as authored. Its expansion is validated where the
  workspace identity it must name is known.
  */
    readonly rubric: Readonly<Record<string, unknown>>;
    readonly benchmark: PlaytestBenchmark | null;
    /**
  The game's fixed-seed UI conformance fixture. Its canonical digest is the
  observation contract's `conformanceFixtureHash`.
  */
    readonly conformance: Readonly<Record<string, unknown>> | null;
}

export const WORKSPACE_PLAYTEST_REQUIRED_KEYS = ["config", "binding", "observation", "rubric"] as const;
export const WORKSPACE_PLAYTEST_OPTIONAL_KEYS = ["benchmark", "conformance"] as const;
const KNOWN_KEYS: ReadonlySet<string> = new Set([...WORKSPACE_PLAYTEST_REQUIRED_KEYS, ...WORKSPACE_PLAYTEST_OPTIONAL_KEYS]);

function withSection<T>(name: string, validate: () => T): T {
    try {
        return validate();
    } catch (error) {
        throw new TypeError(`playtest.${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
}

function assertRubricShape(value: unknown): asserts value is Readonly<Record<string, unknown>> {
    if (!isRecord(value) || value.schemaVersion !== 2 || !Array.isArray(value.metricDefinitions)) {
        throw new TypeError("The rubric must be a v2 metric registry with a metricDefinitions array.");
    }
}

export function parseWorkspacePlaytestSection(value: unknown): WorkspacePlaytestSection {
    if (!isRecord(value)) throw new TypeError("The playtest section must be an object.");
    const unknown = Object.keys(value).find((key) => !KNOWN_KEYS.has(key));
    if (unknown !== undefined) throw new TypeError(`The playtest section has an unknown entry: ${unknown}.`);
    const missing = WORKSPACE_PLAYTEST_REQUIRED_KEYS.find((key) => value[key] === undefined);
    if (missing !== undefined) throw new TypeError(`The playtest section must declare ${missing}.`);

    const config = withSection("config", () => {
        assertPlaytestGameConfig(value.config);
        return value.config;
    });
    const binding = withSection("binding", () => {
        const resolution = resolvePlaytestAdapterBinding(value.binding);
        if (resolution.kind === "rejected") throw new TypeError(resolution.message);
        return value.binding as PlaytestAdapterBinding;
    });
    const observation = withSection("observation", () => {
        assertPlaytestObservationContract(value.observation);
        return value.observation;
    });
    const rubric = withSection("rubric", () => {
        assertRubricShape(value.rubric);
        return value.rubric;
    });
    const benchmark = withSection("benchmark", () => {
        if (value.benchmark === undefined || value.benchmark === null) return null;
        assertPlaytestBenchmark(value.benchmark);
        return value.benchmark;
    });
    const conformance = withSection("conformance", () => {
        if (value.conformance === undefined || value.conformance === null) return null;
        if (!isRecord(value.conformance)) throw new TypeError("The conformance fixture must be an object.");
        return value.conformance;
    });
    return { config, binding, observation, rubric, benchmark, conformance };
}
