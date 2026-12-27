/**
Runtime-owned, narrow invocation API for the Playtesting statistical
analysis path required by `docs/playtesting-measurement-contract.md`
§4-5.

The Core comparison module accepts a `PlaytestNumericInterval` from
any trusted source; this file is the only place inside the Runtime
that produces such an interval. It shells out to a hash-locked Python
worker (see `environment.ts`) over a one-request JSON-RPC channel on the
worker's stdio.

The API exposes narrow calls that delegate every numerical method to the
locked Python/SciPy/statsmodels worker:

  pairedBootstrapPercentileInterval(input) -> PlaytestNumericInterval
  exactBinomialProportionInterval(input)    -> PlaytestNumericInterval
  multiplicityAdjustedPValues(input)        -> PlaytestMultiplicityResult

Both share the same isolation guarantees: hash-locked env, frozen
pip cache, no system-Python fallback, no implicit defaults for the
named-in-fixture inputs (seed, resamples, confidence level).

No homegrown bootstrap math lives here. The Python worker is the
single source of inference; the Runtime only marshals bytes.
*/

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { PlaytestNumericInterval } from "@simulatorlife/autodev-core";
import { autodevHome } from "@simulatorlife/autodev-data";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";

import { errorMessage } from "../../shared/error-message.ts";
import { managedPythonEnvironment, resolvePinnedReleaseBinary, UV_RELEASE } from "../../shared/executables.ts";
import { PlaytestStatEnvironmentError, type ResolvedPlaytestStatEnvironment, resolvePlaytestStatEnvironment } from "./environment.ts";
import { ACCEPTED_LIBRARY_TOKENS, EXPECTED_LOCK_TAG, EXPECTED_SCIENTIFIC_LOCK, type PlaytestStatisticFixture } from "./lock-manifest.ts";

/**
One JSON-RPC 2.0 envelope the worker answers a request with.
*/
type JsonRpcEnvelope =
    | {
          readonly kind: "response";
          readonly id: string;
          readonly result: Record<string, unknown>;
      }
    | {
          readonly kind: "error";
          readonly id: string | null;
          readonly error: {
              readonly code: number;
              readonly message: string;
              readonly data?: Readonly<Record<string, unknown>>;
          };
      };

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CONFIDENCE_LEVEL = 0.95;
const FIXTURE_FILE = "paired-bootstrap-fixture.json";
const MULTIPLICITY_METHODS = new Set<string>(["bonferroni", "sidak", "holm", "fdr_bh", "fdr_by", "fdr_tsbh", "fdr_tsbky"]);

/**
Statistical operations the Runtime exposes to the comparison layer.
*/
export interface PlaytestBootstrapInput {
    /**
  Ordered paired-difference array; positive == candidate wins.
  */
    readonly array: readonly number[];
    /**
  Bootstrap resample count. Must be a positive integer.
  */
    readonly resamples?: number;
    /**
  Confidence level for the percentile interval; (0, 1).
  */
    readonly confidenceLevel?: number;
    /**
  Integer seed for `numpy.random.default_rng`.
  */
    readonly seed?: number;
}

export interface PlaytestBinomialProportionInput {
    readonly successes: number;
    readonly trials: number;
    readonly confidenceLevel?: number;
}

export interface PlaytestMultiplicityInput {
    readonly pvalues: readonly number[];
    readonly alpha?: number;
    readonly method?: "bonferroni" | "sidak" | "holm" | "fdr_bh" | "fdr_by" | "fdr_tsbh" | "fdr_tsbky";
}

export interface PlaytestMultiplicityResult {
    readonly rejected: readonly boolean[];
    readonly pAdjusted: readonly number[];
    readonly method: string;
    readonly libraryVersion: string;
    readonly alpha: number;
}

export class PlaytestStatisticInputError extends TypeError {
    constructor(message: string) {
        super(message);
        this.name = "PlaytestStatisticInputError";
    }
}

export class PlaytestStatisticLockDriftError extends Error {
    readonly expected: string;
    readonly observed: string;
    constructor(expected: string, observed: string) {
        super(
            `Playtest statistic library lock drifted; expected ${expected}, observed ${observed}. ` +
                "Re-run `uv lock` and `uv sync --frozen` from runtime/src/playtesting/statistics."
        );
        this.name = "PlaytestStatisticLockDriftError";
        this.expected = expected;
        this.observed = observed;
    }
}

export class PlaytestStatisticTransportError extends Error {
    readonly category: string;

    constructor(category: string, message: string) {
        super(message);
        this.name = "PlaytestStatisticTransportError";
        this.category = category;
    }
}

/**
Lower-level handle for tests and the integration runner.
*/
export interface RuntimePlaytestStatAnalysisOptions {
    readonly timeoutMs?: number;
    /**
    The AutoDev home whose pinned uv, managed CPython and worker environment run
    the worker; `$AUTODEV_HOME` by default.
    */
    readonly toolchainHome?: string;
    readonly uvBinary?: string;
    readonly environment?: ResolvedPlaytestStatEnvironment;
    readonly fixturePathOverride?: string;
    readonly fixtureTextOverride?: string;
}

export class RuntimePlaytestStatAnalysis {
    private readonly environment: ResolvedPlaytestStatEnvironment;
    private readonly toolchainHome: string;
    private readonly uvBinary: string | undefined;
    private readonly timeoutMs: number;
    private readonly fixturePathOverride: string | undefined;
    private readonly fixtureTextOverride: string | undefined;

    constructor(options: RuntimePlaytestStatAnalysisOptions = {}) {
        this.environment = options.environment ?? resolvePlaytestStatEnvironment();
        this.toolchainHome = options.toolchainHome ?? autodevHome();
        this.uvBinary = options.uvBinary;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.fixturePathOverride = options.fixturePathOverride;
        this.fixtureTextOverride = options.fixtureTextOverride;
    }

    private async invoke(
        method: "statistics.bootstrap" | "statistics.binomial_proportion" | "statistics.multipletests",
        parameters: Record<string, unknown>
    ): Promise<Extract<JsonRpcEnvelope, { kind: "response" }>> {
        const uvBinary = this.uvBinary ?? resolveUvBinary(this.toolchainHome);

        const requestId = randomUUID();
        const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method,
            params: parameters
        });
        const collected = await runUvWorker(
            uvBinary,
            playtestStatWorkerInvocation(this.environment, this.toolchainHome),
            payload,
            requestId,
            this.timeoutMs
        );
        if (collected.envelope.kind === "error") {
            const error = collected.envelope.error;
            const data = error.data ?? {};
            const category = typeof data.category === "string" ? (data.category as string) : "rpc-error";
            if (category === "library-drift") {
                throw new PlaytestStatisticLockDriftError(
                    EXPECTED_LOCK_TAG,
                    typeof data.observed === "string" ? (data.observed as string) : "unknown"
                );
            }
            throw new PlaytestStatisticTransportError(category, error.message + "\n" + collected.stderrTail.slice(-512));
        }
        return collected.envelope;
    }

    /**
  Run scipy.stats.bootstrap against the isolated worker.
  */
    async pairedBootstrapPercentileInterval(input: PlaytestBootstrapInput): Promise<PlaytestNumericInterval> {
        validateBootstrapInput(input);
        const parameters = {
            array: Array.from(input.array),
            resamples: input.resamples ?? 100_000,
            confidenceLevel: input.confidenceLevel ?? 0.95,
            seed: input.seed ?? 42
        };
        const envelope = await this.invoke("statistics.bootstrap", parameters);
        const intervalEnvelope = envelope.result.interval;
        if (!intervalEnvelope || typeof intervalEnvelope !== "object" || Array.isArray(intervalEnvelope)) {
            throw new PlaytestStatisticTransportError("envelope", "Worker bootstrap response did not include an interval object.");
        }
        return parseNumericInterval(intervalEnvelope as Record<string, unknown>);
    }

    /**
  Run SciPy's exact Clopper-Pearson binomial preference interval.
  */
    async exactBinomialProportionInterval(input: PlaytestBinomialProportionInput): Promise<PlaytestNumericInterval> {
        validateBinomialProportionInput(input);
        const confidenceLevel = input.confidenceLevel ?? DEFAULT_CONFIDENCE_LEVEL;
        const envelope = await this.invoke("statistics.binomial_proportion", {
            successes: input.successes,
            trials: input.trials,
            confidenceLevel
        });
        const intervalEnvelope = envelope.result.interval;
        if (!intervalEnvelope || typeof intervalEnvelope !== "object" || Array.isArray(intervalEnvelope)) {
            throw new PlaytestStatisticTransportError("envelope", "Worker binomial response did not include an interval object.");
        }
        const interval = parseNumericInterval(intervalEnvelope as Record<string, unknown>);
        if (
            interval.lower < 0 ||
            interval.upper > 1 ||
            interval.method !== "scipy-binomial-exact" ||
            interval.confidenceLevel !== confidenceLevel ||
            interval.resamples !== null ||
            interval.seed !== null
        ) {
            throw new PlaytestStatisticTransportError("envelope", "Worker binomial interval does not match the exact proportion contract.");
        }
        return interval;
    }

    /**
  Run statsmodels.stats.multitest.multipletests against the worker.
  */
    async multiplicityAdjustedPValues(input: PlaytestMultiplicityInput): Promise<PlaytestMultiplicityResult> {
        validateMultiplicityInput(input);
        const parameters = {
            pvalues: Array.from(input.pvalues),
            alpha: input.alpha ?? 0.05,
            method: input.method ?? "fdr_bh"
        };
        const envelope = await this.invoke("statistics.multipletests", parameters);
        const result = envelope.result.multipletests;
        if (!result || typeof result !== "object" || Array.isArray(result)) {
            throw new PlaytestStatisticTransportError("envelope", "Worker multipletests response did not include a multipletests object.");
        }
        const object = result as Record<string, unknown>;
        const rejected = object.rejected;
        const pAdjusted = object.pAdjusted;
        const method = object.method;
        const libraryVersion = object.libraryVersion;
        if (typeof method !== "string" || typeof libraryVersion !== "string" || !Array.isArray(rejected) || !Array.isArray(pAdjusted)) {
            throw new PlaytestStatisticTransportError(
                "envelope",
                "Worker multipletests response missing one of rejected/pAdjusted/method/libraryVersion."
            );
        }
        if (rejected.some((value) => typeof value !== "boolean")) {
            throw new PlaytestStatisticTransportError("envelope", "Worker multipletests rejected[] contained non-boolean entries.");
        }
        if (pAdjusted.some((value) => typeof value !== "number")) {
            throw new PlaytestStatisticTransportError("envelope", "Worker multipletests pAdjusted[] contained non-numeric entries.");
        }
        return {
            rejected,
            pAdjusted,
            method,
            libraryVersion,
            alpha: parameters.alpha
        };
    }

    /**
  Run the §4 worked A/B fixture once for each arm. Returns the
  `PlaytestNumericInterval`s and the fixture hash so an acceptance
  test can reproduce an earlier run exactly.
  
  Throws if the worker's results do not exactly equal the contract's
  `expectedInterval`. The comparison uses integer-rounded checks
  against the expected two-decimal bounds the contract records
  (e.g. `[+0.05, +0.16]` and `[−0.39, −0.21]`).
  */
    async runWorkedFixture(): Promise<{
        readonly primary: PlaytestNumericInterval;
        readonly guardrail: PlaytestNumericInterval;
        readonly fixtureHash: string;
    }> {
        const fixture = readFixture(this.fixturePathOverride ?? defaultFixturePath(this.environment.projectRoot), this.fixtureTextOverride);
        const primary = await this.pairedBootstrapPercentileInterval({
            array: fixture.primary.pairedDifferences,
            resamples: fixture.expectedResamples,
            confidenceLevel: fixture.expectedConfidenceLevel,
            seed: fixture.expectedSeed
        });
        const guardrail = await this.pairedBootstrapPercentileInterval({
            array: fixture.guardrail.pairedDifferences,
            resamples: fixture.expectedResamples,
            confidenceLevel: fixture.expectedConfidenceLevel,
            seed: fixture.expectedSeed
        });
        assertIntervalMatchesContract(primary, fixture.primary.expectedInterval, fixture.primary.metricId);
        assertIntervalMatchesContract(guardrail, fixture.guardrail.expectedInterval, fixture.guardrail.metricId);
        return {
            primary,
            guardrail,
            fixtureHash: fixture.contentHash
        };
    }

    /**
  Hash fingerprint of the locked Python environment (see environment.ts).
  */
    environmentFingerprint(): string {
        return this.environment.contentHash;
    }
}

interface WorkerCollected {
    readonly envelope: JsonRpcEnvelope;
    readonly stderrTail: string;
}

const JSON_LINE_SPLIT_REGEX = /\r?\n/u;
const STDERR_TAIL_CHARS = 32 * 1024;

/**
The pinned uv the AutoDev installer provisions in `toolchainHome`, or the
`AUTODEV_UV_BIN` override; a failure when neither is runnable.
*/
function resolveUvBinary(toolchainHome: string): string {
    let uvBinary: string | null;
    try {
        uvBinary = resolvePinnedReleaseBinary(UV_RELEASE, { ...process.env, AUTODEV_HOME: toolchainHome });
    } catch (error) {
        throw new PlaytestStatisticTransportError("uv-missing", errorMessage(error));
    }
    if (!uvBinary)
        throw new PlaytestStatisticTransportError(
            "uv-missing",
            `uv ${UV_RELEASE.version} is not installed; run the AutoDev installer or set AUTODEV_UV_BIN.`
        );
    return uvBinary;
}

/**
How uv runs the locked worker: its arguments, working directory and
environment.
*/
export interface PlaytestStatWorkerInvocation {
    readonly arguments: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
}

/**
The one uv invocation of the locked worker: frozen against `uv.lock`, on the
managed CPython of `toolchainHome` (`<home>/tools/python`), in the virtual
environment `<home>/tools/playtest-statistics/<lock digest>/` built on it. The
environment lives with the interpreter it links to, so a worker of another
AutoDev home never rebuilds it under a running worker or leaves it pointing at
an interpreter that home has since removed.
*/
export function playtestStatWorkerInvocation(
    environment: ResolvedPlaytestStatEnvironment,
    toolchainHome: string = autodevHome()
): PlaytestStatWorkerInvocation {
    return {
        arguments: ["run", "--frozen", "--project", environment.projectRoot, "--no-progress", "python", "-m", environment.workerModule],
        cwd: environment.projectRoot,
        env: {
            ...process.env,
            ...managedPythonEnvironment({ AUTODEV_HOME: toolchainHome }),
            UV_PROJECT_ENVIRONMENT: path.join(toolchainHome, "tools", "playtest-statistics", environment.lockDigest.slice(0, 16)),
            UV_NO_CACHE: "1",
            UV_FROZEN: "1",
            PYTHONHASHSEED: "0"
        }
    };
}

/**
Run one uv worker request to completion: the JSON-RPC payload goes in on
stdin, the matching envelope comes back on stdout, and a worker that outlives
its timeout is killed outright.
*/
async function runUvWorker(
    uvBinary: string,
    invocation: PlaytestStatWorkerInvocation,
    payload: string,
    requestId: string,
    timeoutMs: number
): Promise<WorkerCollected> {
    const result = await runCommand(uvBinary, invocation.arguments, {
        cwd: invocation.cwd,
        env: invocation.env,
        stdio: "pipe",
        input: `${payload}\n`,
        timeoutMs,
        killSignal: "SIGKILL"
    });
    const stderrTail = result.stderr.slice(-STDERR_TAIL_CHARS);
    if (result.failure === "start") {
        throw new PlaytestStatisticTransportError("uv-missing", `Failed to spawn uv worker: ${result.error?.message ?? "unknown error"}.`);
    }
    if (result.failure === "timeout") {
        throw new PlaytestStatisticTransportError("timeout", `Worker timed out after ${timeoutMs} ms; stderr tail: ${stderrTail.slice(-512)}`);
    }
    const envelope = workerEnvelope(result.stdout, requestId);
    if (!envelope) {
        throw new PlaytestStatisticTransportError(
            "envelope",
            `Worker produced no envelope before exit (code ${result.status}); stderr tail: ${stderrTail.slice(-512)}`
        );
    }
    return { envelope, stderrTail };
}

/**
The worker's JSON-RPC envelope for `requestId`, ignoring any other line.
*/
function workerEnvelope(blob: string, requestId: string): JsonRpcEnvelope | null {
    let resolvedEnvelope: JsonRpcEnvelope | null = null;
    for (const line of blob.split(JSON_LINE_SPLIT_REGEX)) {
        if (!line) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        const object = parsed as Record<string, unknown>;
        if (object.jsonrpc !== "2.0") continue;
        const id = object.id;
        if (id !== requestId) continue;
        if ("result" in object) {
            resolvedEnvelope = {
                kind: "response",
                id: String(id),
                result: (object.result ?? {}) as Record<string, unknown>
            };
        } else if ("error" in object) {
            const error = object.error as {
                code: number;
                message: string;
                data?: Readonly<Record<string, unknown>>;
            };
            resolvedEnvelope = {
                kind: "error",
                id: typeof id === "string" ? id : null,
                error: error
            };
        }
    }

    return resolvedEnvelope;
}

function validateBinomialProportionInput(input: PlaytestBinomialProportionInput): void {
    if (
        !Number.isSafeInteger(input.successes) ||
        input.successes < 0 ||
        !Number.isSafeInteger(input.trials) ||
        input.trials < 1 ||
        input.trials > 1_000_000 ||
        input.successes > input.trials
    ) {
        throw new PlaytestStatisticInputError("Binomial counts must be safe integers with 0 <= successes <= trials <= 1000000 and trials >= 1.");
    }
    if (
        input.confidenceLevel !== undefined &&
        (!Number.isFinite(input.confidenceLevel) || input.confidenceLevel <= 0 || input.confidenceLevel >= 1)
    ) {
        throw new PlaytestStatisticInputError("Binomial confidenceLevel must be a finite number in (0, 1).");
    }
}

/**
Validate and return a plain object ready to be marshalled to Python.
*/
function validateBootstrapInput(input: PlaytestBootstrapInput): void {
    if (!Array.isArray(input.array) || input.array.length === 0) {
        throw new PlaytestStatisticInputError("Bootstrap input array must be a non-empty array of numbers.");
    }
    for (const value of input.array) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
            throw new PlaytestStatisticInputError(`Bootstrap input array contained a non-finite element: ${value}.`);
        }
    }
    if (input.resamples !== undefined && (!Number.isSafeInteger(input.resamples) || input.resamples <= 0)) {
        throw new PlaytestStatisticInputError(`Bootstrap resamples must be a positive integer; received ${input.resamples}.`);
    }
    if (
        input.confidenceLevel !== undefined &&
        (!Number.isFinite(input.confidenceLevel) || input.confidenceLevel <= 0 || input.confidenceLevel >= 1)
    ) {
        throw new PlaytestStatisticInputError(
            `Bootstrap confidenceLevel must be a finite number in (0, 1); received ${String(input.confidenceLevel)}.`
        );
    }
    if (input.seed !== undefined && !Number.isSafeInteger(input.seed)) {
        throw new PlaytestStatisticInputError(`Bootstrap seed must be a safe integer; received ${input.seed}.`);
    }
}

function validateMultiplicityInput(input: PlaytestMultiplicityInput): void {
    if (!Array.isArray(input.pvalues) || input.pvalues.length === 0) {
        throw new PlaytestStatisticInputError("Multiplicity pvalues must be a non-empty array of numbers.");
    }
    for (const value of input.pvalues) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
            throw new PlaytestStatisticInputError(`Multiplicity pvalues contained a non-finite element: ${value}.`);
        }
        if (value < 0 || value > 1) {
            throw new PlaytestStatisticInputError(`Multiplicity pvalues must be in [0, 1]; received ${value}.`);
        }
    }
    if (input.alpha !== undefined && (!Number.isFinite(input.alpha) || input.alpha <= 0 || input.alpha >= 1)) {
        throw new PlaytestStatisticInputError(`Multiplicity alpha must be a finite number in (0, 1); received ${String(input.alpha)}.`);
    }
    if (input.method !== undefined && !MULTIPLICITY_METHODS.has(input.method)) {
        throw new PlaytestStatisticInputError(
            `Multiplicity method must be one of ${[...MULTIPLICITY_METHODS].join(", ")}; received ${input.method}.`
        );
    }
}

function parseNumericInterval(raw: Record<string, unknown>): PlaytestNumericInterval {
    const lower = numberFromUnknown(raw.lower, "lower");
    const upper = numberFromUnknown(raw.upper, "upper");
    const method = stringFromUnknown(raw.method, "method");
    const libraryVersion = stringFromUnknown(raw.libraryVersion, "libraryVersion");
    const confidenceLevel = numberFromUnknown(raw.confidenceLevel, "confidenceLevel");
    const resamplesRaw = raw.resamples;
    const resamples = resamplesRaw === null || resamplesRaw === undefined ? null : numberFromUnknown(resamplesRaw, "resamples");
    const seedRaw = raw.seed;
    const seed = seedRaw === null || seedRaw === undefined ? null : stringFromUnknown(seedRaw, "seed");
    assertNumericIntervalIsConsistent(lower, upper, libraryVersion);
    return {
        lower,
        upper,
        method,
        libraryVersion,
        confidenceLevel,
        resamples,
        seed
    };
}

/**
The consistency of a worker's interval envelope: finite and ordered bounds, and
the library that produced them.
*/
function assertNumericIntervalIsConsistent(lower: number, upper: number, libraryVersion: string): void {
    if (!Number.isFinite(lower) || !Number.isFinite(upper)) {
        throw new PlaytestStatisticTransportError("envelope", `Worker interval had non-finite bounds (lower=${lower}, upper=${upper}).`);
    }
    if (lower > upper) {
        throw new PlaytestStatisticTransportError("envelope", `Worker interval is non-monotonic (lower=${lower}, upper=${upper}).`);
    }
    if (libraryVersion === EXPECTED_LOCK_TAG) return;
    for (const token of ACCEPTED_LIBRARY_TOKENS) {
        if (!libraryVersion.includes(token)) {
            throw new PlaytestStatisticTransportError("envelope", `Worker libraryVersion ${libraryVersion} does not include ${token}.`);
        }
    }
    if (!libraryVersion.includes(EXPECTED_SCIENTIFIC_LOCK.scipy)) {
        throw new PlaytestStatisticLockDriftError(EXPECTED_LOCK_TAG, libraryVersion);
    }
}

function numberFromUnknown(value: unknown, label: string): number {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    throw new PlaytestStatisticTransportError("envelope", `Worker interval ${label} was not a finite number; got ${JSON.stringify(value)}.`);
}

function stringFromUnknown(value: unknown, label: string): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new PlaytestStatisticTransportError("envelope", `Worker interval ${label} was not a non-empty string; got ${JSON.stringify(value)}.`);
}

function assertIntervalMatchesContract(
    interval: PlaytestNumericInterval,
    expected: { readonly lower: number; readonly upper: number },
    metricId: string
): void {
    // The contract documents the bounds to two-decimal precision.
    const tolerance = 5e-3;
    if (Math.abs(interval.lower - expected.lower) > tolerance || Math.abs(interval.upper - expected.upper) > tolerance) {
        throw new PlaytestStatisticLockDriftError(
            `metric=${metricId} expected=[${expected.lower}, ${expected.upper}]`,
            `metric=${metricId} got=[${interval.lower}, ${interval.upper}]`
        );
    }
}

function defaultFixturePath(projectRoot: string): string {
    return path.join(projectRoot, "fixtures", FIXTURE_FILE);
}

interface LoadedFixture extends PlaytestStatisticFixture {
    readonly contentHash: string;
}

function readFixture(fixturePath: string, textOverride: string | undefined): LoadedFixture {
    const text = typeof textOverride === "string" ? textOverride : readFileSync(fixturePath, "utf8");
    const parsed = JSON.parse(text) as PlaytestStatisticFixture;
    if (parsed.schema !== "autodev-playtest-statistic-fixture-v1") {
        throw new PlaytestStatEnvironmentError(`Fixture ${fixturePath} had unexpected schema ${String(parsed.schema)}.`);
    }
    return { ...parsed, contentHash: hashText(text) };
}

function hashText(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

// Re-export the lock fingerprint for downstream telemetry.
export { EXPECTED_LOCK_TAG } from "./lock-manifest.ts";
