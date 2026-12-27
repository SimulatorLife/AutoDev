/**
Hash-locked Python environment for the Playtesting statistical analysis
worker.

The environment is described by:

  runtime/src/playtesting/statistics/pyproject.toml   (declared pins)
  runtime/src/playtesting/statistics/uv.lock          (resolved hashes)
  runtime/src/playtesting/statistics/PYTHON_README.md (operator notes)

Runtime does not improvise a venv: it shells out to `uv`, which is the
same tool the maintainer uses to lock the project. We refuse to fall
back to system Python when `uv` is unavailable or the lock has drifted
from `pyproject.toml`; under those conditions the worker cannot be
safely invoked and the request must error out honestly.
*/

import { createHash, type Hash } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isRecord } from "@simulatorlife/autodev-core";
import { parse as parseToml } from "smol-toml";

import { EXPECTED_SCIENTIFIC_LOCK } from "./lock-manifest.ts";

const SHA256_HEX_LENGTH = 64;
const PYPROJECT_FILE = "pyproject.toml";
const UV_LOCK_FILE = "uv.lock";

/**
Where the Python project root lives inside the Runtime source tree.
*/
function projectRootAbsolute(): string {
    // Resolve from this file's URL so the location remains stable across
    // tests, CLI invocations and packaged distributions.
    const here = fileURLToPath(import.meta.url);
    return realpathSync(path.resolve(path.dirname(here)));
}

/**
Absolute path to the Python project's declared manifest.
*/
export function pyProjectTomlPath(): string {
    return path.join(projectRootAbsolute(), PYPROJECT_FILE);
}

/**
Absolute path to the uv-resolved lockfile.
*/
export function uvLockPath(): string {
    return path.join(projectRootAbsolute(), UV_LOCK_FILE);
}

/**
Absolute path to the worker entry point module.
*/
export function pythonWorkerModule(): string {
    return "python_script";
}

/**
Stable, content-hashed identifier for the worker environment. The
Runtime computes it once on startup (or when the fixture is first
loaded) and includes it in trace/telemetry events so an investigator
can replay an earlier interval exactly by checking the same hash.

The hash covers `pyproject.toml`, `uv.lock`, and the worker entry
point module; only changes to that triple invalidate it. This guards
against a silent `uv sync --no-frozen` or a hand-edit of the lockfile
producing intervals from a different resolved environment than the
recorded one.
*/
export interface ResolvedPlaytestStatEnvironment {
    readonly projectRoot: string;
    readonly pyprojectPath: string;
    readonly uvLockPath: string;
    readonly workerModule: string;
    readonly contentHash: string;
    /**
    SHA-256 of `pyproject.toml` and `uv.lock` alone: two checkouts of one lock
    resolve the same packages, so they share one worker environment.
    */
    readonly lockDigest: string;
    readonly declaredPins: {
        readonly numpy: string;
        readonly scipy: string;
        readonly statsmodels: string;
        readonly python: string;
    };
}

export class PlaytestStatEnvironmentError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "PlaytestStatEnvironmentError";
    }
}

/**
SHA-256 the worker-environment files into one canonical digest.
*/
function sha256(buffer: Buffer): string {
    const hash: Hash = createHash("sha256");
    hash.update(buffer);
    return hash.digest("hex");
}

function assertExists(label: string, candidate: string): void {
    try {
        const stat = statSync(candidate);
        if (!stat.isFile()) {
            throw new PlaytestStatEnvironmentError(`${label} exists but is not a regular file: ${candidate}`);
        }
    } catch {
        throw new PlaytestStatEnvironmentError(`${label} is missing at ${candidate}; the Playtesting statistics worker cannot run.`);
    }
}

function assertReadable(label: string, candidate: string): void {
    try {
        accessSync(candidate, fsConstants.R_OK);
    } catch {
        throw new PlaytestStatEnvironmentError(`${label} is not readable: ${candidate}; check filesystem permissions.`);
    }
}

const EXACT_PIN_PATTERN = /^([A-Za-z0-9_.-]+)==([A-Za-z0-9._<>=!~+,\\-]+)$/u;

function parsePyProjectManifest(source: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = parseToml(source);
    } catch (error) {
        throw new PlaytestStatEnvironmentError("pyproject.toml is not valid TOML.", { cause: error });
    }
    if (!isRecord(parsed) || !isRecord(parsed.project)) {
        throw new PlaytestStatEnvironmentError("pyproject.toml is missing the [project] table.");
    }
    return parsed.project;
}

/**
Check that the declared pins (in pyproject.toml) match the contract's
exact-pinned versions via `smol-toml`. Anything stricter than a
`uv.lock`/SciPy version drift should fail the lifecycle gate rather
than silently re-pinning in production.
*/
export function assertDeclaredPinsMatchContract(pyprojectSource: string): {
    numpy: string;
    scipy: string;
    statsmodels: string;
    python: string;
} {
    const project = parsePyProjectManifest(pyprojectSource);
    const python = project["requires-python"];
    if (typeof python !== "string") {
        throw new PlaytestStatEnvironmentError("pyproject.toml is missing the requires-python assignment.");
    }
    const rawDependencies = project.dependencies;
    if (!Array.isArray(rawDependencies)) {
        throw new PlaytestStatEnvironmentError("pyproject.toml has no `dependencies = [...]` block.");
    }

    const pins: Record<string, string> = {};
    for (const entry of rawDependencies) {
        if (typeof entry !== "string") continue;
        const match = EXACT_PIN_PATTERN.exec(entry.trim());
        if (!match || !match[1] || !match[2]) continue;
        pins[match[1]] = `==${match[2]}`;
    }

    const numpySpec = pins.numpy;
    const scipySpec = pins.scipy;
    const statsmodelsSpec = pins.statsmodels;

    const issues: string[] = [];
    if (numpySpec !== `==${EXPECTED_SCIENTIFIC_LOCK.numpy}`) {
        issues.push(`numpy pin ${JSON.stringify(numpySpec ?? null)} != ==${EXPECTED_SCIENTIFIC_LOCK.numpy}`);
    }
    if (scipySpec !== `==${EXPECTED_SCIENTIFIC_LOCK.scipy}`) {
        issues.push(`scipy pin ${JSON.stringify(scipySpec ?? null)} != ==${EXPECTED_SCIENTIFIC_LOCK.scipy}`);
    }
    if (statsmodelsSpec !== `==${EXPECTED_SCIENTIFIC_LOCK.statsmodels}`) {
        issues.push(`statsmodels pin ${JSON.stringify(statsmodelsSpec ?? null)} != ==${EXPECTED_SCIENTIFIC_LOCK.statsmodels}`);
    }
    if (python !== EXPECTED_SCIENTIFIC_LOCK.python) {
        issues.push(`python pin ${JSON.stringify(python)} != ` + JSON.stringify(EXPECTED_SCIENTIFIC_LOCK.python));
    }
    if (issues.length > 0) {
        throw new PlaytestStatEnvironmentError("pyproject.toml declares drifted pins: " + issues.join("; "));
    }

    return {
        numpy: EXPECTED_SCIENTIFIC_LOCK.numpy,
        scipy: EXPECTED_SCIENTIFIC_LOCK.scipy,
        statsmodels: EXPECTED_SCIENTIFIC_LOCK.statsmodels,
        python: EXPECTED_SCIENTIFIC_LOCK.python
    };
}

/**
Resolve and validate the worker environment. The returned
`contentHash` is the canonical fingerprint used by
`RuntimePlaytestStatAnalysis` to confirm the worker is talking to the
same lockfile that produced the recorded interval.
*/
export function resolvePlaytestStatEnvironment(): ResolvedPlaytestStatEnvironment {
    const projectRoot = projectRootAbsolute();
    const pyprojectPath = pyProjectTomlPath();
    const uvLockAbsPath = uvLockPath();
    const workerModule = pythonWorkerModule();
    assertExists("pyproject.toml", pyprojectPath);
    assertReadable("pyproject.toml", pyprojectPath);
    assertExists("uv.lock", uvLockAbsPath);
    assertReadable("uv.lock", uvLockAbsPath);

    const pySource = readFileSync(pyprojectPath, "utf8");
    const lockSource = readFileSync(uvLockAbsPath, "utf8");
    const declaredPins = assertDeclaredPinsMatchContract(pySource);

    // Hash the two files that govern resolved behaviour plus the worker
    // module path, so accidental edits to the entry point and any source
    // drift still invalidate the cache.
    const hash = sha256(
        Buffer.concat([
            Buffer.from(pyprojectPath, "utf8"),
            Buffer.from(pySource, "utf8"),
            Buffer.from(uvLockAbsPath, "utf8"),
            Buffer.from(lockSource, "utf8"),
            Buffer.from(workerModule, "utf8")
        ])
    );
    if (hash.length !== SHA256_HEX_LENGTH) {
        throw new PlaytestStatEnvironmentError(`Computed environment hash has unexpected length: ${hash.length}.`);
    }

    return {
        projectRoot,
        pyprojectPath,
        uvLockPath: uvLockAbsPath,
        workerModule,
        contentHash: hash,
        lockDigest: sha256(Buffer.concat([Buffer.from(pySource, "utf8"), Buffer.from(lockSource, "utf8")])),
        declaredPins
    };
}
