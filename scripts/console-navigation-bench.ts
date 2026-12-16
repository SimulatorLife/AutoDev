// Benchmark for the Console's navigation latency.
//
//   node scripts/console-navigation-bench.ts [--url http://127.0.0.1:3300] [--samples 3]
//
// Measures server-render wait per canonical Console route so changes to a
// route's read set can be compared before and after.

interface RouteSample {
    readonly ok: boolean;
    readonly status: number;
    readonly ms: number;
    readonly bytes: number;
    readonly error?: string;
}

interface RouteSummary {
    readonly route: string;
    readonly min: number;
    readonly median: number;
    readonly max: number;
    readonly bytes: number;
    readonly status: number;
}

const cliArguments = process.argv.slice(2);

function readOption(name: string, fallback: string): string {
    const index = cliArguments.indexOf(name);
    if (index === -1 || index + 1 >= cliArguments.length) return fallback;
    return cliArguments[index + 1] ?? fallback;
}

const BASE_URL = readOption("--url", process.env.AUTODEV_CONSOLE_URL ?? "http://127.0.0.1:3300");
const SAMPLES = Number(readOption("--samples", "3"));
const TIMEOUT_MS = Number(readOption("--timeout", "180000"));

const ROUTES: readonly string[] = [
    "/overview",
    "/agents",
    "/providers",
    "/providers?tab=models",
    "/providers/codex",
    "/tools",
    "/skills",
    "/mcps",
    "/hooks",
    "/prompts",
    "/permissions",
    "/evaluations",
    "/github",
    "/playtesting",
    "/workspaces",
    "/usage"
];

function writeLine(line = ""): void {
    process.stdout.write(`${line}\n`);
}

function milliseconds(value: number): string {
    return value.toFixed(0).padStart(7);
}

function median(values: readonly number[]): number {
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    if (sorted.length === 0) return 0;
    return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0);
}

async function sample(routePath: string): Promise<RouteSample> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const started = performance.now();
    try {
        const response = await fetch(BASE_URL + routePath, {
            signal: controller.signal,
            headers: { accept: "text/html" }
        });
        const body = await response.text();
        const elapsed = performance.now() - started;
        return {
            ok: response.ok,
            status: response.status,
            ms: elapsed,
            bytes: Buffer.byteLength(body)
        };
    } catch (error) {
        return {
            ok: false,
            status: 0,
            ms: performance.now() - started,
            bytes: 0,
            error: error instanceof Error ? error.message : String(error)
        };
    } finally {
        clearTimeout(timer);
    }
}

async function measureRoute(route: string): Promise<RouteSummary> {
    const samples: RouteSample[] = [];
    for (let index = 0; index < SAMPLES; index += 1) {
        // Sequential samples intentionally distinguish cold first read from warm reads.
        // eslint-disable-next-line no-await-in-loop -- benchmark samples must run sequentially to avoid self-contention
        samples.push(await sample(route));
    }
    const times = samples.map((entry) => entry.ms);
    const lastSample = samples.at(-1);
    return {
        route,
        min: Math.min(...times),
        median: median(times),
        max: Math.max(...times),
        bytes: lastSample?.bytes ?? 0,
        status: lastSample?.status ?? 0
    };
}

writeLine(`Console navigation latency against ${BASE_URL}`);
writeLine(`samples per route: ${SAMPLES}   timeout: ${TIMEOUT_MS}ms`);
writeLine();
writeLine("route".padEnd(24) + "min ms".padStart(9) + "med ms".padStart(9) + "max ms".padStart(9) + "   bytes".padStart(9) + "  status");

const results: RouteSummary[] = [];
for (const route of ROUTES) {
    // Routes are measured sequentially so concurrent server renders do not skew timings.
    // eslint-disable-next-line no-await-in-loop -- sequential benchmark measurement per route
    const summary = await measureRoute(route);
    results.push(summary);
    writeLine(
        route.padEnd(24) +
            milliseconds(summary.min) +
            milliseconds(summary.median) +
            milliseconds(summary.max) +
            String(summary.bytes).padStart(9) +
            `  ${summary.status}`
    );
}

const slowest = [...results].sort((left, right) => right.median - left.median);
writeLine();
writeLine("slowest routes by median:");
for (const entry of slowest.slice(0, 5)) {
    writeLine(`  ${entry.route.padEnd(24)}${entry.median.toFixed(0)}ms`);
}
