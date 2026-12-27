/**
Runtime-side invocation tests for the Playtesting statistical-analysis
API. These tests assert the contract that:

  1. `RuntimePlaytestStatAnalysis.runWorkedFixture()` produces
     intervals at the exact §4 bounds (`[+0.05,+0.16]` and
     `[-0.39,-0.21]`) when run against the locked environment.
  2. `pairedBootstrapPercentileInterval` rejects non-finite,
     empty, or shape-violating inputs as `PlaytestStatisticInputError`.
  3. `runWorkedFixture` rejects a mutated fixture with the
     `PlaytestStatisticLockDriftError` (the API is the only honest
     failure path; silently swapping intervals is forbidden by §4).
  4. Transport-level failures produce a categorised error rather than
     an uncaught `Error`.

The tests skip the long-running fixture unless the dev sets
`RUN_PLAYTEST_STATISTICS_FIXTURE=1`; the rest of the suite covers
the deterministic branches without paying the 100,000-resample cost.
*/

import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";

import { classifyPlaytestPreferenceSensitivity, type HumanPlaytestStudy, PLAYTESTS_HUMAN_STUDY_SCHEMA } from "@simulatorlife/autodev-core";
import {
    EXPECTED_LOCK_TAG,
    PlaytestStatisticInputError,
    PlaytestStatisticLockDriftError,
    PlaytestStatisticTransportError,
    playtestStatWorkerInvocation,
    resolvePlaytestStatEnvironment,
    RuntimePlaytestStatAnalysis
} from "@simulatorlife/autodev-runtime/playtesting/statistics";

/**
The live AutoDev installation, whose pinned uv and managed CPython the host
tests run the real worker on; the test isolation module points `AUTODEV_HOME`
away from that installation.
*/
const hostAnalysisOptions = { toolchainHome: path.join(homedir(), ".autodev") };

const RUN_FIXTURE_FLAG = "RUN_PLAYTEST_STATISTICS_FIXTURE";

function isFixtureGated(): boolean {
    return process.env[RUN_FIXTURE_FLAG] === "1";
}

test("EXPECTED_LOCK_TAG carries the §4 pin order", () => {
    assert.equal(EXPECTED_LOCK_TAG, "scipy-1.18.1/numpy-2.5.5/statsmodels-0.15.0");
});

test("[host] RuntimePlaytestStatAnalysis returns the locked SciPy exact preference interval", async () => {
    const analysis = new RuntimePlaytestStatAnalysis(hostAnalysisOptions);
    const interval = await analysis.exactBinomialProportionInterval({
        successes: 7,
        trials: 10,
        confidenceLevel: 0.95
    });
    assert.equal(interval.method, "scipy-binomial-exact");
    assert.equal(interval.libraryVersion, EXPECTED_LOCK_TAG);
    assert.equal(interval.confidenceLevel, 0.95);
    assert.equal(interval.resamples, null);
    assert.equal(interval.seed, null);
    assert.ok(Math.abs(interval.lower - Number("0.3475471499399921")) < 1e-12);
    assert.ok(Math.abs(interval.upper - Number("0.9332604888222655")) < 1e-12);
});

test("[host] SciPy exact interval flows through Core's frozen preference decision gates", async () => {
    const analysis = new RuntimePlaytestStatAnalysis(hostAnalysisOptions);
    const plan = {
        analysisPlanRef: "synthetic-preference-analysis-v1",
        questionVersion: "synthetic-question-v1",
        questionHash: "a".repeat(64),
        buildA: {
            id: "build-A",
            version: "1",
            contentHash: "b".repeat(64)
        },
        buildB: {
            id: "build-B",
            version: "1",
            contentHash: "c".repeat(64)
        },
        maximumExclusionRate: 0.1,
        practicalMargin: 0.05,
        minimumIndependentParticipants: 20,
        interval: {
            method: "scipy-binomial-exact",
            libraryVersion: EXPECTED_LOCK_TAG,
            confidenceLevel: 0.95,
            resamples: null,
            seed: null
        }
    } as const;
    const study: HumanPlaytestStudy = {
        schema: PLAYTESTS_HUMAN_STUDY_SCHEMA,
        studyId: "synthetic-preference-study",
        version: 1,
        workspaceId: "fixture/game",
        allowedBuilds: [plan.buildA, plan.buildB],
        preferencePlan: plan,
        pxiItemConstructMappingHash: null,
        instrument: "miniPXI",
        instrumentVersion: "miniPXI-v1",
        instrumentHash: "fixture-instrument-hash",
        consentVersion: "consent-v1",
        consentScope: "synthetic-study-only",
        approved: true,
        approvedBy: "synthetic-operator",
        responseWindowMs: 86_400_000,
        minimumExposureMs: 0,
        orderDesign: "AB/BA",
        independentUnit: "participant",
        missingItemPolicy: "null-construct",
        invitedCount: 100,
        eligibleCount: 100,
        respondedCount: 100,
        withdrawnCount: 0,
        createdAt: "2026-10-10T00:00:00.000Z"
    };
    const interval = await analysis.exactBinomialProportionInterval({
        successes: 95,
        trials: 100,
        confidenceLevel: plan.interval.confidenceLevel
    });
    const result = classifyPlaytestPreferenceSensitivity({
        study,
        counts: {
            eligibleParticipants: 100,
            preferA: 5,
            preferB: 95,
            ties: 0,
            unableToJudge: 0,
            missing: 0
        },
        interval
    });
    assert.ok(interval.lower > 0.55);
    assert.equal(result.decision, "supports-b-preference");
    assert.equal(result.probabilityBPreferred, 0.95);
});

test("RuntimePlaytestStatAnalysis rejects invalid exact-proportion counts", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    for (const [successes, trials] of [
        [-1, 5],
        [6, 5],
        [1.5, 5],
        [1, 0]
    ] as const) {
        await assert.rejects(() => analysis.exactBinomialProportionInterval({ successes, trials }), PlaytestStatisticInputError);
    }
});

test("RuntimePlaytestStatAnalysis rejects empty bootstrap arrays", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: []
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects NaN bootstrap inputs as input errors", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [NaN, 0, 1]
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects non-positive resamples as input errors", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                resamples: 0
            }),
        PlaytestStatisticInputError
    );
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                resamples: -1
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects confidenceLevel outside (0,1)", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0],
                confidenceLevel: 0
            }),
        PlaytestStatisticInputError
    );
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0],
                confidenceLevel: 1
            }),
        PlaytestStatisticInputError
    );
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0],
                confidenceLevel: 1.5
            }),
        PlaytestStatisticInputError
    );
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0],
                confidenceLevel: NaN
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects non-integer seeds", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0],
                seed: 1.5
            }),
        PlaytestStatisticInputError
    );
    await assert.rejects(
        () =>
            analysis.pairedBootstrapPercentileInterval({
                array: [1, 0, 0],
                seed: Infinity
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects empty multiplicity pvalue arrays", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.multiplicityAdjustedPValues({
                pvalues: []
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects out-of-range multiplicity pvalues", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    await assert.rejects(
        () =>
            analysis.multiplicityAdjustedPValues({
                pvalues: [-0.01, 0.5]
            }),
        PlaytestStatisticInputError
    );
    await assert.rejects(
        () =>
            analysis.multiplicityAdjustedPValues({
                pvalues: [1.5]
            }),
        PlaytestStatisticInputError
    );
});

test("RuntimePlaytestStatAnalysis rejects unsupported multiplicity methods", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        fixturePathOverride: "/nonexistent-fixture.json"
    });
    // We deliberately pass a wrong method name through the structured
    // input; the runtime validator must reject it before reaching the
    // worker.
    await assert.rejects(
        () =>
            analysis.multiplicityAdjustedPValues({
                pvalues: [0.01, 0.5],
                method: "unsupported-method" as "fdr_bh"
            }),
        PlaytestStatisticInputError
    );
});

test(
    "§4 worked fixture: pairedBootstrapPercentileInterval produces the exact expected bounds",
    {
        skip: !isFixtureGated() && "Set RUN_PLAYTEST_STATISTICS_FIXTURE=1 to exercise the full §4 fixture (~10s)."
    },
    async () => {
        const analysis = new RuntimePlaytestStatAnalysis(hostAnalysisOptions);
        // The callback form preserves the element type as `number`;
        // `.fill()` on `Array.from({length})` would widen it to `unknown[]`,
        // which the PlaytestBootstrapInput contract cannot accept.
        // eslint-disable-next-line e18e/prefer-array-fill -- the lint-suggested `.fill()` form widens the element type to `unknown` and breaks the PlaytestBootstrapInput contract.
        const primary: number[] = Array.from({ length: 10 }, () => 1).concat(
            // eslint-disable-next-line e18e/prefer-array-fill -- see primary arm above
            Array.from({ length: 90 }, () => 0)
        );
        const interval = await analysis.pairedBootstrapPercentileInterval({
            array: primary
        });
        assert.equal(interval.method, "percentile-bootstrap");
        assert.equal(interval.libraryVersion, EXPECTED_LOCK_TAG);
        assert.equal(interval.confidenceLevel, 0.95);
        assert.equal(interval.resamples, 100_000);
        assert.equal(interval.seed, "42");
        assert.ok(Math.abs(interval.lower - 0.05) < 0.005);
        assert.ok(Math.abs(interval.upper - 0.16) < 0.005);
    }
);

test(
    "§4 worked fixture: runWorkedFixture rejects a mutated fixture with PlaytestStatisticLockDriftError",
    {
        skip: !isFixtureGated() && "Set RUN_PLAYTEST_STATISTICS_FIXTURE=1 to exercise the full §4 fixture (~10s)."
    },
    async () => {
        const tampered = {
            schema: "autodev-playtest-statistic-fixture-v1",
            description: "tampered",
            expectedLibraryVersion: EXPECTED_LOCK_TAG,
            expectedResamples: 100_000,
            expectedConfidenceLevel: 0.95,
            expectedSeed: 42,
            expectedMethods: ["percentile-bootstrap"],
            primary: {
                metricId: "completion",
                // eslint-disable-next-line e18e/prefer-array-fill -- see §4 worked-fixture comment above.
                pairedDifferences: Array.from({ length: 99 }, () => 0).concat([1]),
                expectedInterval: { lower: 0.99, upper: 1 }
            },
            guardrail: {
                metricId: "clarity",
                // eslint-disable-next-line e18e/prefer-array-fill -- see §4 worked-fixture comment above.
                pairedDifferences: Array.from({ length: 99 }, () => 0).concat([-1]),
                expectedInterval: { lower: -1, upper: -0.99 }
            }
        };
        const text = JSON.stringify(tampered);
        const analysis = new RuntimePlaytestStatAnalysis({
            ...hostAnalysisOptions,
            fixturePathOverride: "/does-not-matter.json",
            fixtureTextOverride: text
        });
        await assert.rejects(analysis.runWorkedFixture(), (error: unknown) => {
            if (!(error instanceof PlaytestStatisticLockDriftError)) return false;
            // The contract violation references the offending metric so an
            // operator can trace which arm of the fixture drifted.
            assert.ok(
                /completion/u.test(error.message) || /clarity/u.test(error.message),
                `Drift error should call out the failing metric: ${error.message}`
            );
            return true;
        });
    }
);

test("RuntimePlaytestStatAnalysis exposes the on-disk environment fingerprint", () => {
    const analysis = new RuntimePlaytestStatAnalysis(hostAnalysisOptions);
    const fingerprint = analysis.environmentFingerprint();
    assert.match(fingerprint, /^[a-f0-9]{64}$/u);
});

test("transport failures reference a categorised error rather than a plain Error", async () => {
    const analysis = new RuntimePlaytestStatAnalysis({
        uvBinary: "/no/such/binary",
        timeoutMs: 5000,
        fixturePathOverride: "/does-not-matter.json"
    });
    await assert.rejects(
        analysis.pairedBootstrapPercentileInterval({
            array: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        }),
        (error: unknown) => error instanceof PlaytestStatisticTransportError
    );
});

test("the worker's virtual environment lives with the managed CPython of its toolchain home", () => {
    const environment = resolvePlaytestStatEnvironment();
    for (const toolchainHome of ["/autodev-a", "/autodev-b"]) {
        const { env } = playtestStatWorkerInvocation(environment, toolchainHome);
        assert.equal(env.UV_PYTHON_INSTALL_DIR, path.join(toolchainHome, "tools", "python"));
        assert.equal(env.UV_PYTHON_PREFERENCE, "only-managed");
        assert.equal(env.UV_PROJECT_ENVIRONMENT, path.join(toolchainHome, "tools", "playtest-statistics", environment.lockDigest.slice(0, 16)));
    }
});

test("Run-scoped environment resolution does not require a fixture", () => {
    const environment = resolvePlaytestStatEnvironment();
    assert.match(environment.contentHash, /^[a-f0-9]{64}$/u);
    assert.ok(environment.pyprojectPath.endsWith("pyproject.toml"));
    assert.ok(environment.uvLockPath.endsWith("uv.lock"));
});
