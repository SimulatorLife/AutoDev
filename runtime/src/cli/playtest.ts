/**
`autodev playtest init` and `autodev playtest check`.

Onboarding a game should cost one declarative section, not a scattered set of
manifests plus a hand-maintained digest generator. Every hand-authored
Playtesting manifest lives in the `playtest` section of the workspace's
tracked `autodev.jsonc`: `init` adds the section (preserving every comment and
other section), `check` verifies it end to end before a workspace is
approved, and `check --write-hashes` regenerates the digests AutoDev derives.

Scaffolding ships no invented measurement intent. An empty rubric is reported
as empty rather than filled with plausible defaults, because a metric registry
AutoDev made up would silently become the game's own stated intent.
*/
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
    assertPlaytestGameConfig,
    assertPlaytestObservationContract,
    expandPlaytestRegistry,
    isGenericPlaytestAdapter,
    isRecord,
    type PlaytestAdapterBinding,
    type PlaytestJsonSchema,
    type PlaytestObservationContract,
    PLAYTESTS_ADAPTER_BINDING_SCHEMA,
    PLAYTESTS_GENERIC_ADAPTER_COMMAND,
    PLAYTESTS_REQUIRED_BINDINGS,
    resolvePlaytestAdapterBinding,
    unboundPlaytestMethods,
    WORKSPACE_CONFIG_FILE,
    WORKSPACE_PLAYTEST_REQUIRED_KEYS
} from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { z } from "zod";
import {
    editWorkspaceConfig,
    readWorkspaceConfig,
    readWorkspaceConfigDocument,
    type WorkspaceConfigEdit
} from "@simulatorlife/autodev-data/workspaces";

import {
    derivedBenchmarkDigests,
    observationSchemaHash,
    playtestBenchmarkContentHash,
    playtestManifestHash,
    playtestSectionDigests,
    withObservationSchemaHash
} from "../playtesting/hash-chain.ts";
import { PLAYTESTS_BUILTIN_POLICY_IDS } from "../playtesting/policies.ts";
import { errorMessage } from "../shared/error-message.ts";
import { formatConformanceReport, runPlaytestConformance } from "./playtest-conformance.ts";
import { PLAYTESTS_SCAFFOLD_BODY_COUNT, scaffoldAdapterModule, scaffoldBinding } from "./playtest-scaffold.ts";

/**
The `autodev.jsonc` section this command owns.
*/
const PLAYTESTS_WORKSPACE_SECTION = "playtest";
/**
The placeholder entry a plain `init` declares. It names no real file on
purpose: `init` writes no adapter code, and `conformance` reports this entry
until the game points it at its own module (or `init --scaffold <path>`
generates one there).
*/
const PLAYTESTS_PLACEHOLDER_ENTRY = "replace-with-the-game-adapter-module.js";
const SCAFFOLD_FACTORY_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const SCAFFOLD_ADAPTER_SCHEMAS: PlaytestAdapterBinding["schemas"] = {
    observation: { type: "object", properties: {} },
    action: { type: "object", properties: {} },
    event: { type: "object", properties: {} }
};
const HASH_MISMATCH = "hash-mismatch" as const;
const WRITE_HASHES_HINT = ' Run "autodev playtest check --write-hashes" to regenerate it.';

type PlaytestSubsection = (typeof WORKSPACE_PLAYTEST_REQUIRED_KEYS)[number] | "benchmark" | "conformance";
const playtestProblemSeveritySchema = z.enum(["error", "warning"]);
const playtestProblemCodeSchema = z.enum([
    "missing-section",
    "invalid-json",
    "invalid-config",
    "invalid-contract",
    "invalid-rubric",
    "invalid-conformance",
    "invalid-workspace-config",
    "hash-mismatch",
    "empty-rubric",
    "invalid-binding",
    "incomplete-binding",
    "unknown-policy"
]);

export const playtestCheckProblemSchema = z
    .strictObject({
        severity: playtestProblemSeveritySchema,
        code: playtestProblemCodeSchema,
        section: z.string(),
        message: z.string()
    })
    .readonly();
export type PlaytestCheckProblem = z.infer<typeof playtestCheckProblemSchema>;

const playtestCommandMessageSchema = z
    .strictObject({
        level: z.enum(["info", "warning", "error"]),
        text: z.string()
    })
    .readonly();

export type PlaytestCommandMessage = z.infer<typeof playtestCommandMessageSchema>;

const playtestCommandResultObjectSchema = z.strictObject({
    exitCode: z.number().int(),
    messages: z.array(playtestCommandMessageSchema).readonly()
});

const playtestCheckReportObjectSchema = z.strictObject({
    problems: z.array(playtestCheckProblemSchema).readonly(),
    hashes: z.record(z.string(), z.string()).readonly()
});

export const playtestCheckReportSchema = playtestCheckReportObjectSchema.readonly();
export type PlaytestCheckReport = z.infer<typeof playtestCheckReportSchema>;

export const playtestCommandResultSchema = playtestCommandResultObjectSchema.readonly();
export type PlaytestCommandResult = z.infer<typeof playtestCommandResultSchema>;

export const playtestCheckCommandResultSchema = playtestCommandResultObjectSchema.extend(playtestCheckReportObjectSchema.shape).readonly();
export type PlaytestCheckCommandResult = z.infer<typeof playtestCheckCommandResultSchema>;

function sectionName(subsection: PlaytestSubsection): string {
    return `${PLAYTESTS_WORKSPACE_SECTION}.${subsection}`;
}

type PlaytestDocument =
    | {
          readonly ok: true;
          readonly playtest: Readonly<Record<string, unknown>> | null;
      }
    | { readonly ok: false; readonly problem: PlaytestCheckProblem };

/**
The raw `playtest` section, parsed but not validated, so each sub-section can
be reported on its own. Null when the file has no such section.
*/
function readPlaytestDocument(checkoutRoot: string): PlaytestDocument {
    const document = readWorkspaceConfigDocument(checkoutRoot);
    if (document.status === "absent") return { ok: true, playtest: null };
    if (document.status === "invalid") {
        return {
            ok: false,
            problem: {
                severity: "error",
                code: "invalid-json",
                section: PLAYTESTS_WORKSPACE_SECTION,
                message: document.message
            }
        };
    }
    const playtest = document.value[PLAYTESTS_WORKSPACE_SECTION];
    if (playtest === undefined) return { ok: true, playtest: null };
    if (!isRecord(playtest)) {
        return {
            ok: false,
            problem: {
                severity: "error",
                code: "invalid-json",
                section: PLAYTESTS_WORKSPACE_SECTION,
                message: `The ${WORKSPACE_CONFIG_FILE} playtest section must be an object.`
            }
        };
    }
    return { ok: true, playtest };
}

/**
Verify the workspace's `playtest` section.

Reads only; it never repairs. `init` writes, `check` reports, so a check that
silently fixed a digest would be indistinguishable from an integration that
was already correct.
*/
export function checkPlaytestIntegration(checkoutRoot: string): PlaytestCheckReport {
    const problems: PlaytestCheckProblem[] = [];
    const hashes: Record<string, string> = {};
    const document = readPlaytestDocument(checkoutRoot);
    if (!document.ok) return { problems: [document.problem], hashes };
    const playtest = document.playtest;
    if (playtest === null) {
        problems.push({
            severity: "error",
            code: "missing-section",
            section: PLAYTESTS_WORKSPACE_SECTION,
            message: `${WORKSPACE_CONFIG_FILE} declares no playtest section. Run "autodev playtest init" to create it.`
        });
        return { problems, hashes };
    }
    for (const key of WORKSPACE_PLAYTEST_REQUIRED_KEYS) {
        if (playtest[key] !== undefined) continue;
        problems.push({
            severity: "error",
            code: "missing-section",
            section: sectionName(key),
            message: `${sectionName(key)} is missing. Run "autodev playtest init" to add it.`
        });
    }
    for (const [key, value] of Object.entries(playtest)) {
        if (value !== undefined && value !== null) hashes[`${PLAYTESTS_WORKSPACE_SECTION}.${key}`] = playtestManifestHash(value);
    }

    checkGameConfig(playtest.config, problems);
    const binding = checkAdapterBinding(playtest.binding, problems);
    checkObservationContract(playtest, binding, problems);
    checkMetricRegistry(playtest.rubric, problems);
    checkBenchmarkDigests(playtest, binding, problems);
    checkConformanceFixture(playtest.conformance, problems);

    if (problems.every((problem) => problem.severity !== "error")) {
        // Every sub-section checks out on its own; the file as a whole must
        // still validate, because that is what the Runtime reads.
        const whole = readWorkspaceConfig(checkoutRoot);
        if (whole.status === "invalid") {
            problems.push({
                severity: "error",
                code: "invalid-workspace-config",
                section: PLAYTESTS_WORKSPACE_SECTION,
                message: `${WORKSPACE_CONFIG_FILE} does not validate: ${whole.message}`
            });
        }
    }
    return { problems, hashes };
}

function checkGameConfig(value: unknown, problems: PlaytestCheckProblem[]): void {
    if (value === undefined) return;
    const section = sectionName("config");
    try {
        assertPlaytestGameConfig(value);
    } catch (error) {
        problems.push({
            severity: "error",
            code: "invalid-config",
            section,
            message: `${section} is not a valid playtest configuration: ${errorMessage(error)}`
        });
    }
    const config = isRecord(value) ? value : {};
    const adapter = config.adapter;
    const command = isRecord(adapter) && Array.isArray(adapter.command) ? (adapter.command as unknown[]) : null;
    if (command !== null && command.every((entry) => typeof entry === "string") && !isGenericPlaytestAdapter(command as string[])) {
        problems.push({
            severity: "error",
            code: "invalid-config",
            section,
            message: `${section} must use AutoDev's generic adapter command; game-written protocol adapters are not supported.`
        });
    }
    const policies = Array.isArray(config.policies) ? config.policies.filter((entry): entry is string => typeof entry === "string") : [];
    for (const policyId of policies) {
        if (PLAYTESTS_BUILTIN_POLICY_IDS.has(policyId)) continue;
        problems.push({
            severity: "error",
            code: "unknown-policy",
            section,
            message: `${section} declares policy "${policyId}", which AutoDev cannot run. Supported policies: ${[...PLAYTESTS_BUILTIN_POLICY_IDS].join(", ")}.`
        });
    }
}

function checkAdapterBinding(value: unknown, problems: PlaytestCheckProblem[]): PlaytestAdapterBinding | null {
    if (value === undefined) return null;
    const section = sectionName("binding");
    const resolution = resolvePlaytestAdapterBinding(value);
    if (resolution.kind === "rejected") {
        problems.push({
            severity: "error",
            code: "invalid-binding",
            section,
            message: `${section} is not a usable adapter binding: ${resolution.message}`
        });
        return null;
    }
    const binding = value as PlaytestAdapterBinding;
    const optional = unboundPlaytestMethods(binding).filter((method) => !PLAYTESTS_REQUIRED_BINDINGS.includes(method));
    if (optional.length > 0) {
        problems.push({
            severity: "warning",
            code: "incomplete-binding",
            section,
            message: `${section} does not bind ${optional.join(", ")}; those protocol methods are unavailable for this game.`
        });
    }
    return binding;
}

function checkObservationContract(
    playtest: Readonly<Record<string, unknown>>,
    binding: PlaytestAdapterBinding | null,
    problems: PlaytestCheckProblem[]
): void {
    const value = playtest.observation;
    if (value === undefined) return;
    const section = sectionName("observation");
    let contract: PlaytestObservationContract;
    try {
        assertPlaytestObservationContract(value);
        contract = value;
    } catch (error) {
        problems.push({
            severity: "error",
            code: "invalid-contract",
            section,
            message: `${section} does not satisfy the observation contract: ${errorMessage(error)}`
        });
        return;
    }
    const expectedFixtureHash = playtestSectionDigests({
        config: null,
        rubric: null,
        conformance: playtest.conformance
    }).conformanceFixtureHash;
    if ((contract.conformanceFixtureHash?.toLowerCase() ?? null) !== expectedFixtureHash) {
        problems.push({
            severity: "error",
            code: HASH_MISMATCH,
            section,
            message: `${section} records conformanceFixtureHash ${String(contract.conformanceFixtureHash)} but the playtest.conformance section derives ${String(expectedFixtureHash)}.${WRITE_HASHES_HINT}`
        });
    }
    if (binding === null) return;
    const expected = observationSchemaHash(binding.schemas.observation as PlaytestJsonSchema);
    if (contract.schemaHash.toLowerCase() !== expected.toLowerCase()) {
        problems.push({
            severity: "error",
            code: HASH_MISMATCH,
            section,
            message: `${section} records schemaHash ${contract.schemaHash} but the adapter binding's observation schema hashes to ${expected}.${WRITE_HASHES_HINT}`
        });
    }
}

function checkMetricRegistry(value: unknown, problems: PlaytestCheckProblem[]): void {
    if (value === undefined) return;
    const section = sectionName("rubric");
    if (!isRecord(value) || value.schemaVersion !== 2 || !Array.isArray(value.metricDefinitions)) {
        problems.push({
            severity: "error",
            code: "invalid-rubric",
            section,
            message: `${section} must be a v2 metric registry with a metricDefinitions array.`
        });
        return;
    }
    if (value.metricDefinitions.length === 0 && Object.keys(value).length === 2) {
        problems.push({
            severity: "warning",
            code: "empty-rubric",
            section,
            message: `${section} declares no metrics. AutoDev does not invent them; add the game's own dimensions, or the analysis will have nothing to score.`
        });
        return;
    }
    try {
        expandPlaytestRegistry(value);
    } catch (error) {
        problems.push({
            severity: "error",
            code: "invalid-rubric",
            section,
            message: `${section} is not a valid v2 metric registry: ${errorMessage(error)}`
        });
    }
}

function checkConformanceFixture(value: unknown, problems: PlaytestCheckProblem[]): void {
    if (value === undefined || value === null || isRecord(value)) return;
    const section = sectionName("conformance");
    problems.push({
        severity: "error",
        code: "invalid-conformance",
        section,
        message: `${section} must be an object or null.`
    });
}

/**
The digests AutoDev derives for this section: the rubric's canonical digest,
and the binding's schema digests the benchmark cross-references.

The benchmark repeats these fields, which is exactly why a game would
otherwise hand-maintain them. They are read here and written by
`--write-hashes`.
*/
function derivedDigests(
    playtest: Readonly<Record<string, unknown>>,
    binding: PlaytestAdapterBinding | null
): {
    readonly rubricHash: string;
    readonly observationSchemaHash: string;
    readonly actionSchemaHash: string;
    readonly eventSchemaHash: string;
} | null {
    if (binding === null || playtest.rubric === undefined) return null;
    try {
        assertPlaytestObservationContract(playtest.observation);
    } catch {
        return null;
    }
    return {
        rubricHash: playtestManifestHash(playtest.rubric),
        observationSchemaHash: observationSchemaHash(binding.schemas.observation as PlaytestJsonSchema),
        actionSchemaHash: playtestManifestHash(binding.schemas.action),
        eventSchemaHash: playtestManifestHash(binding.schemas.event)
    };
}

function checkBenchmarkDigests(
    playtest: Readonly<Record<string, unknown>>,
    binding: PlaytestAdapterBinding | null,
    problems: PlaytestCheckProblem[]
): void {
    const benchmark = playtest.benchmark;
    const digests = derivedDigests(playtest, binding);
    if (digests === null || !isRecord(benchmark)) return;
    const section = sectionName("benchmark");
    const expected = Object.entries(derivedBenchmarkDigests(digests));
    for (const [field, value] of expected) {
        const recorded = benchmark[field];
        if (typeof recorded !== "string" || recorded.toLowerCase() !== value.toLowerCase()) {
            problems.push({
                severity: "error",
                code: HASH_MISMATCH,
                section,
                message: `${section} records ${field} as ${String(recorded)} but it is derived as ${value}.${WRITE_HASHES_HINT}`
            });
        }
    }
    const expectedContentHash = playtestBenchmarkContentHash(benchmark as never);
    if (typeof benchmark.contentHash !== "string" || benchmark.contentHash.toLowerCase() !== expectedContentHash.toLowerCase()) {
        problems.push({
            severity: "error",
            code: HASH_MISMATCH,
            section,
            message: `${section} records contentHash as ${String(benchmark.contentHash)} but its content hashes to ${expectedContentHash}.${WRITE_HASHES_HINT}`
        });
    }
}

function resolvedBinding(value: unknown): PlaytestAdapterBinding | null {
    return resolvePlaytestAdapterBinding(value).kind === "resolved" ? (value as PlaytestAdapterBinding) : null;
}

/**
Regenerate every digest this command owns, from the sections' own content,
editing only those fields so comments and other sections are untouched.
*/
export function writePlaytestHashes(checkoutRoot: string): PlaytestCheckReport {
    const document = readPlaytestDocument(checkoutRoot);
    const playtest = document.ok ? document.playtest : null;
    if (playtest === null) return checkPlaytestIntegration(checkoutRoot);

    const binding = resolvedBinding(playtest.binding);
    const edits: WorkspaceConfigEdit[] = [];
    if (binding !== null) {
        try {
            assertPlaytestObservationContract(playtest.observation);
            const { schemaHash } = withObservationSchemaHash(playtest.observation, binding.schemas.observation as PlaytestJsonSchema);
            const { conformanceFixtureHash } = playtestSectionDigests({
                config: null,
                rubric: null,
                conformance: playtest.conformance
            });
            edits.push(
                {
                    path: [PLAYTESTS_WORKSPACE_SECTION, "observation", "schemaHash"],
                    value: schemaHash
                },
                {
                    path: [PLAYTESTS_WORKSPACE_SECTION, "observation", "conformanceFixtureHash"],
                    value: conformanceFixtureHash
                }
            );
        } catch {
            // Reported by the check below; nothing to regenerate.
        }
    }

    const digests = derivedDigests(playtest, binding);
    if (digests !== null && isRecord(playtest.benchmark)) {
        const { contentHash: _previous, ...content } = playtest.benchmark;
        const derived = derivedBenchmarkDigests(digests);
        const contentHash = playtestBenchmarkContentHash({
            ...content,
            ...derived
        } as never);
        const regenerated = Object.entries({ ...derived, contentHash });
        for (const [field, value] of regenerated) {
            edits.push({
                path: [PLAYTESTS_WORKSPACE_SECTION, "benchmark", field],
                value
            });
        }
    }
    if (edits.length > 0) editWorkspaceConfig(checkoutRoot, edits);
    return checkPlaytestIntegration(checkoutRoot);
}

function defaultGameConfig(): Record<string, unknown> {
    return {
        schemaVersion: 1,
        adapter: {
            transport: "stdio-jsonl",
            // AutoDev's adapter, not a game-written one. The game declares
            // bindings; AutoDev speaks the protocol.
            command: [...PLAYTESTS_GENERIC_ADAPTER_COMMAND]
        },
        modes: ["headless"],
        scenarios: ["default"],
        scenarioFamilies: { default: "general" },
        policies: ["random"],
        budget: {
            episodes: 10,
            maxStepsPerEpisode: 200,
            workers: 1,
            wallTimeMinutes: 10
        },
        analysis: {
            critic: "playtest-analyst",
            maxReviewedSessions: 4,
            reviewSelection: {
                surveillanceSessions: 2,
                discoverySessions: 2,
                discoverySignal: null
            },
            visualCapture: "off",
            counterfactuals: "off",
            understandingProbes: "off",
            learningCohorts: "off",
            humanCalibration: "off"
        },
        reporting: { githubIssues: "disabled" }
    };
}

/**
The declarative binding a plain `init` declares. Its placeholders name what
the game must replace; nothing here encodes the game's measurement intent.
*/
function defaultBinding(): PlaytestAdapterBinding {
    return {
        schema: PLAYTESTS_ADAPTER_BINDING_SCHEMA,
        schemaVersion: 1,
        tier: "declarative",
        entry: PLAYTESTS_PLACEHOLDER_ENTRY,
        factory: "createGame",
        // Placeholders, clearly marked: a game must declare what its own
        // schemas are rather than inherit these.
        schemas: SCAFFOLD_ADAPTER_SCHEMAS,
        // No `capabilities` binding: AutoDev derives the advertisement from
        // these schemas, so a game-supplied one would never be called.
        bindings: {
            reset: { export: "reset" },
            observe: { export: "observe" },
            legalActions: { export: "legalActions" },
            step: { export: "step" },
            outcome: { export: "outcome" }
        }
    };
}

function defaultObservationContract(observationSchema: PlaytestAdapterBinding["schemas"]["observation"]): PlaytestObservationContract {
    return withObservationSchemaHash(
        {
            schemaVersion: 1 as const,
            mode: "headless" as const,
            cohort: "default",
            visibilityMode: "structured" as const,
            // One required placeholder so the contract is well formed; the game
            // replaces it with what a player can actually observe.
            fields: [
                {
                    fieldPath: "replace-with-observable-field",
                    unit: null,
                    displayRounding: null,
                    revelationTiming: "before-action" as const,
                    playerRuleRef: "replace-with-the-rule-a-player-can-see"
                }
            ],
            uiEquivalence: "unverified" as const,
            conformanceFixtureHash: null
        },
        observationSchema as PlaytestJsonSchema
    );
}

/**
Add every missing required sub-section of `playtest` to `autodev.jsonc`.

Sub-sections the game already wrote are left exactly as they are, and so is
the rest of the file. Nothing here encodes measurement intent: the rubric
starts empty and says so, because a metric AutoDev invented would be
indistinguishable from one the game chose.
*/
export function initPlaytestIntegration(checkoutRoot: string, options: { readonly binding?: PlaytestAdapterBinding } = {}): PlaytestCommandResult {
    const document = readPlaytestDocument(checkoutRoot);
    if (!document.ok) {
        return {
            exitCode: 1,
            messages: [{ level: "error", text: `error: ${document.problem.message}` }]
        };
    }
    const existing = document.playtest ?? {};
    const binding = options.binding ?? resolvedBinding(existing.binding) ?? defaultBinding();
    const defaults: Readonly<Record<(typeof WORKSPACE_PLAYTEST_REQUIRED_KEYS)[number], unknown>> = {
        config: defaultGameConfig(),
        binding,
        observation: defaultObservationContract(binding.schemas.observation),
        // Deliberately empty. AutoDev will not guess the game's quality
        // dimensions; an invented metric would read as the game's own.
        rubric: { schemaVersion: 2, metricDefinitions: [] }
    };
    const edits: WorkspaceConfigEdit[] = WORKSPACE_PLAYTEST_REQUIRED_KEYS.filter(
        (key) => existing[key] === undefined || (key === "binding" && options.binding !== undefined)
    ).map((key) => ({
        path: [PLAYTESTS_WORKSPACE_SECTION, key],
        value: defaults[key]
    }));
    try {
        editWorkspaceConfig(checkoutRoot, edits);
    } catch (error) {
        return {
            exitCode: 1,
            messages: [{ level: "error", text: `error: ${errorMessage(error)}` }]
        };
    }
    return {
        exitCode: 0,
        messages: [
            {
                level: "info",
                text: `initialised the playtest section of ${WORKSPACE_CONFIG_FILE}; run "autodev playtest check" before requesting approval`
            }
        ]
    };
}

/**
Write the generated-scaffold pair: the module whose bodies throw, at the path
the operator names in the game's own source tree, and the binding that
declares AutoDev wrote them.

Never overwrites. A game that has started implementing must not have its work
replaced by a fresh set of stubs, so a second scaffold request is reported
rather than silently regenerating over the top.
*/
export function scaffoldPlaytestIntegration(checkoutRoot: string, declared: string, requestedFactory = "createGame"): PlaytestCommandResult {
    if (!declared || declared.startsWith("--")) {
        return {
            exitCode: 1,
            messages: [
                {
                    level: "error",
                    text: "error: scaffold needs the path of the adapter module to generate, relative to the checkout root."
                }
            ]
        };
    }
    const root = path.resolve(checkoutRoot);
    const modulePath = path.resolve(root, declared);
    if (modulePath === root || !isPathWithin(root, modulePath)) {
        return {
            exitCode: 1,
            messages: [
                {
                    level: "error",
                    text: "error: the scaffold module must be inside the checkout."
                }
            ]
        };
    }
    const entry = path.relative(root, modulePath).split(path.sep).join("/");
    const document = readPlaytestDocument(root);
    if (!document.ok) {
        return {
            exitCode: 1,
            messages: [{ level: "error", text: `error: ${document.problem.message}` }]
        };
    }
    if (existsSync(modulePath) || document.playtest?.binding !== undefined) {
        return {
            exitCode: 1,
            messages: [
                {
                    level: "error",
                    text: `error: ${entry} or ${sectionName("binding")} already exists; not regenerating over work in progress.`
                }
            ]
        };
    }
    const factory = SCAFFOLD_FACTORY_PATTERN.test(requestedFactory) ? requestedFactory : "createGame";
    mkdirSync(path.dirname(modulePath), { recursive: true });
    writeFileSync(modulePath, scaffoldAdapterModule({ factory, fileName: entry }), "utf8");
    // The rest of the section comes with it, so a scaffolded game is onboarded
    // by this one command rather than by init plus a second run.
    const initialized = initPlaytestIntegration(root, {
        binding: scaffoldBinding({ factory, entry })
    });
    if (initialized.exitCode !== 0) return initialized;
    return {
        exitCode: 0,
        messages: [
            ...initialized.messages,
            {
                level: "info",
                text: `generated ${entry} with ${String(PLAYTESTS_SCAFFOLD_BODY_COUNT)} throwing bodies; replace each one, then run "autodev playtest conformance".`
            }
        ]
    };
}

/**
Run the workspace check and keep its existing actionable CLI report.
*/
export function runPlaytestCheck(checkoutRoot: string, shouldWriteHashes: boolean): PlaytestCheckCommandResult {
    const report = shouldWriteHashes ? writePlaytestHashes(checkoutRoot) : checkPlaytestIntegration(checkoutRoot);
    const errors = report.problems.filter((problem) => problem.severity === "error");
    const messages: PlaytestCommandMessage[] = report.problems.map((problem) => ({
        level: problem.severity,
        text: `${problem.severity}: ${problem.message}`
    }));
    if (errors.length > 0) {
        messages.push({
            level: "error",
            text: `playtest check failed: ${String(errors.length)} blocking ${errors.length === 1 ? "problem" : "problems"}`
        });
    } else {
        messages.push({ level: "info", text: "playtest check passed" });
    }
    return {
        exitCode: errors.length > 0 ? 1 : 0,
        problems: report.problems,
        hashes: report.hashes,
        messages
    };
}

/**
Run the game's own episode and report where it stopped.

Asynchronous because the episode is real: it loads the game's entry module
and speaks the protocol to it. Exit code is non-zero when it does not hold
up, so onboarding a game can gate on it.
*/
export async function runPlaytestConformanceCommand(checkoutRoot: string): Promise<PlaytestCommandResult> {
    const report = await runPlaytestConformance(checkoutRoot);
    return {
        exitCode: report.ok ? 0 : 1,
        messages: [
            {
                level: report.ok ? "info" : "error",
                text: formatConformanceReport(report)
            }
        ]
    };
}
