import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

const IMAGE_ID = "sha256:92b0ff83ef1cd99278da42deccec15fb0797620e11a931ced5fa0fae0bcf575b";

/**
The OTLP receiver token the fixture publishes. The secret file and the key
file state the same value, the way the real bootstrap does.
*/
const STUB_OTLP_API_KEY = "stub-openlit-otlp-api-key-00000000000000000000000000000000";

/**
The failure Docker Desktop's API proxy produces when the Engine does not
answer within its 10-second deadline, and the message Compose derives from
it. The version in the message is the one Compose asked with, and the Engine
serves it: the Engine simply did not answer in time.
*/
const ENGINE_TIMEOUT_COMPOSE_ERROR = [
    "dependency failed to start: request returned 500 Internal Server Error for API route and version http://%2FUsers%2Fhenrykirk%2F.docker%2Frun%2Fdocker.sock/v1.51/containers/c98f3e577bcf249a7bcb1e3b20b65921eeefe0f017fdf8ff191d7e05e1f267ae/json, check if the server supports the requested API version"
].join("\n");

/**
A Compose failure that no retry can fix.
*/
const DETERMINISTIC_COMPOSE_ERROR = ["validating config/openlit/docker-compose.yml: services.clickhouse.environment must be a mapping"].join("\n");

/**
The health-gate failure a starved Engine produces: the health check cannot
start inside the container, so the container is recorded unhealthy and
Compose refuses to start the service that depends on it.
*/
const UNHEALTHY_DEPENDENCY_COMPOSE_ERROR = ["dependency failed to start: container openlit-clickhouse is unhealthy"].join("\n");

interface Fixture {
    readonly root: string;
    readonly codexHome: string;
    readonly bin: string;
    readonly state: string;
}

function writeExecutable(path: string, content: string): void {
    writeFileSync(path, content);
    chmodSync(path, 0o755);
}

/**
A throwaway repository root with stubbed `docker`, `curl`, `node` and `pnpm` on the
PATH, so the real `up.sh` runs end to end without a Docker Engine, a
ClickHouse, or a network.
*/
function createFixture(): Fixture {
    const root = mkdtempSync(join(tmpdir(), "autodev-openlit-up-"));
    const codexHome = mkdtempSync(join(tmpdir(), "autodev-openlit-codex-"));
    const bin = mkdtempSync(join(tmpdir(), "autodev-openlit-bin-"));
    const state = mkdtempSync(join(tmpdir(), "autodev-openlit-state-"));

    mkdirSync(join(root, "config", "openlit", "assets"), { recursive: true });
    mkdirSync(join(root, "patches", "openlit"), { recursive: true });
    mkdirSync(join(root, "scripts", "openlit"), { recursive: true });

    writeFileSync(
        join(root, "config", "openlit", "docker-compose.yml"),
        "services:\n  clickhouse:\n    image: clickhouse/clickhouse-server:24.4.1\n"
    );
    writeFileSync(join(root, "config", "openlit", "openlit.env"), "PORT=3000\n");
    writeFileSync(
        join(root, "config", "openlit", "assets", "clickhouse-config.xml"),
        "<clickhouse>\n    <query_log>\n        <table_ttl>604800</table_ttl>\n    </query_log>\n</clickhouse>\n"
    );
    for (const asset of ["clickhouse-users.xml", "clickhouse-init.sh", "otel-collector-config.yaml"]) {
        writeFileSync(join(root, "config", "openlit", "assets", asset), "stub\n");
    }
    writeFileSync(join(root, "patches", "openlit", "01-stub.patch"), "stub\n");

    copyFileSync(join(repositoryRoot, "scripts", "openlit", "up.sh"), join(root, "scripts", "openlit", "up.sh"));

    // The secret bootstrap only has to publish the files the runner reads,
    // the way the build step only has to publish the lock file the runner
    // verifies. Generating, rotating, and persisting secrets is the
    // bootstrap suite's subject (tests/openlit/bootstrap-secrets.test.ts),
    // and every scenario here was paying for it with a dozen process
    // spawns: five random secrets, five reads of the secret file, and a
    // git lookup, none of which the runner's convergence depends on.
    writeExecutable(
        join(root, "scripts", "openlit", "bootstrap-secrets.sh"),
        `#!/usr/bin/env bash
set -euo pipefail
secret_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --secret-file) secret_file="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$(dirname "$secret_file")"
cat > "$secret_file" <<'SECRETS'
OPENLIT_DB_PASSWORD=stub-openlit-database-password
AUTODEV_CONTROL_API_TOKEN=stub-autodev-control-api-token
OPENLIT_OTLP_API_KEY=${STUB_OTLP_API_KEY}
AUTODEV_OPENLIT_USAGE_TOKEN=stub-autodev-openlit-usage-token
AUTODEV_PLAYTEST_CONTROL_API_TOKEN=stub-autodev-playtest-control-token
SECRETS
chmod 0600 "$secret_file"
`
    );
    writeExecutable(
        join(root, "scripts", "openlit", "bootstrap-otlp-key.sh"),
        `#!/usr/bin/env bash
set -euo pipefail
key_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --key-file) key_file="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$(dirname "$key_file")"
echo "${STUB_OTLP_API_KEY}" > "$key_file"
chmod 0600 "$key_file"
`
    );

    // The build step only has to publish the lock file the runner verifies.
    writeExecutable(
        join(root, "scripts", "openlit", "build-local.sh"),
        `#!/usr/bin/env bash
set -euo pipefail
cat > "$AUTODEV_OPENLIT_LOCK_FILE" <<LOCK
AUTODEV_OPENLIT_PINNED_COMMIT=9938c66638666ca5d3bcb850350faa82e510924b
AUTODEV_OPENLIT_PATCH_SET_HASH=c92e721b28270f33
AUTODEV_OPENLIT_IMAGE_TAG=autodev-openlit:openlit-9938c6663866-pc92e721b28270f33
AUTODEV_OPENLIT_IMAGE_ID=$STUB_IMAGE_ID
AUTODEV_OPENLIT_IMAGE_DIGEST=$STUB_IMAGE_ID
AUTODEV_OPENLIT_IMAGE_LOCK_BUILT_AT=2026-10-24T13:59:54Z
LOCK
`
    );

    writeExecutable(
        join(bin, "docker"),
        `#!/usr/bin/env bash
set -uo pipefail
case "\${1:-}" in
  info)
    # The Engine answers until the stack has been asked to start once, so the
    # "engine stops answering" case models a failure during the Compose phase
    # rather than a missing prerequisite.
    if [[ -f "$STUB_STATE_DIR/engine-down" && -s "$STUB_STATE_DIR/compose-calls" ]]; then
      echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2
      exit 1
    fi
    # The Engine reports its platform when the caller asks for it, the way
    # the runner reads it before it builds the image.
    if [[ "$*" == *"--format"* ]]; then
      printf '%s\\n' "linux/arm64"
    fi
    exit 0
    ;;
  image)
    printf '%s\\n' "$STUB_IMAGE_ID"
    exit 0
    ;;
  inspect)
    if [[ -f "$STUB_STATE_DIR/unhealthy-openlit" && "\${*: -1}" == "openlit" ]]; then
      printf 'unhealthy\\n'
    else
      printf 'healthy\\n'
    fi
    exit 0
    ;;
  compose)
    # Compose is invoked as \`compose --env-file … -f … up -d\`,
    # \`compose ... restart ...\`, and \`compose -f … exec -T …\`, so the
    # subcommand is found by scanning the arguments rather than by position.
    mode=""
    for argument in "$@"; do
      case "$argument" in
        version) mode="version" ;;
        up) mode="up" ;;
        exec) mode="exec" ;;
        restart) mode="restart" ;;
      esac
    done
    if [[ "$mode" == "version" ]]; then
      exit 0
    fi
    if [[ "$mode" == "restart" ]]; then
      printf '%s\\n' "\${*: -1}" >> "$STUB_STATE_DIR/restarts"
      if [[ "\${*: -1}" == "openlit" ]]; then
        rm -f "$STUB_STATE_DIR/unhealthy-openlit"
      fi
      exit 0
    fi
    if [[ "$mode" == "exec" ]]; then
      # The in-container query answers only while the stack is ready.
      if [[ -f "$STUB_STATE_DIR/readiness-down" ]]; then
        exit 22
      fi
      # The diagnostic log discovery lists the persistent system logs.
      if [[ "$*" == *"engine = 'MergeTree'"* ]]; then
        if [[ -n "\${STUB_SYSTEM_LOG_ROWS:-}" ]]; then
          printf '%s\\n' "$STUB_SYSTEM_LOG_ROWS"
        else
          printf '%s\\n' processors_profile_log query_log trace_log
        fi
        exit 0
      fi
      # The retention statements are read from stdin; keep them so a test can
      # assert what the runner asked ClickHouse to do.
      if [[ "$*" == *"--queries-file"* ]]; then
        cat > "$STUB_STATE_DIR/retention-statements.sql"
        exit 0
      fi
      exit 0
    fi
    if [[ "$mode" == "up" ]]; then
      calls=$(( $(cat "$STUB_STATE_DIR/compose-calls" 2>/dev/null || echo 0) + 1 ))
      printf '%s' "$calls" > "$STUB_STATE_DIR/compose-calls"
      if [[ "$calls" -le "$STUB_COMPOSE_FAILURES" ]]; then
        printf '%s\\n' "$STUB_COMPOSE_ERROR" >&2
        exit 1
      fi
      echo " Container openlit-clickhouse  Running"
    fi
    exit 0
    ;;
esac
exit 0
`
    );

    // The readiness probes answer only while the stubbed stack is "up", and the
    // published ClickHouse port can be starved on its own.
    writeExecutable(
        join(bin, "curl"),
        `#!/usr/bin/env bash
set -uo pipefail
url="\${*: -1}"
if [[ -f "$STUB_STATE_DIR/unhealthy-openlit" ]]; then
  exit 22
fi
if [[ -f "$STUB_STATE_DIR/readiness-down" ]]; then
  exit 22
fi
if [[ -f "$STUB_STATE_DIR/port-down" && "$url" == *":8123"* ]]; then
  exit 22
fi
exit 0
`
    );

    // The catalog synchronization steps are not what this test governs.
    // Optional stub script overrides how Usage contract verification behaves.
    // `up.sh` runs these scripts with `node` when it is on the PATH and through
    // `pnpm` otherwise, so both are stubbed the same way.
    const scriptStub = `#!/usr/bin/env bash
if [[ "$*" == *"verify-deployed-usage.ts"* && -n "\${STUB_VERIFY_SCRIPT:-}" ]]; then
  exec bash "$STUB_VERIFY_SCRIPT"
fi
exit 0
`;
    writeExecutable(join(bin, "pnpm"), scriptStub);
    writeExecutable(join(bin, "node"), scriptStub);

    return { root, codexHome, bin, state };
}

interface RunOptions {
    /**
  How many `compose up` calls fail with the Engine's 500.
  */
    readonly composeFailures?: number;
    /**
  The message the failing `compose up` prints.
  */
    readonly composeError?: string;
    /**
  Whether the Docker Engine answers `docker info`.
  */
    readonly engineResponsive?: boolean;
    /**
  Whether the stubbed stack reports itself ready.
  */
    readonly readiness?: boolean;
    /**
  Whether the published ClickHouse port is unreachable.
  */
    readonly publishedPortUnreachable?: boolean;
    /**
  Whether the stubbed openlit container starts out unhealthy.
  */
    readonly unhealthyOpenlit?: boolean;
    /**
  The ClickHouse configuration the runner reads. It defaults to a
  configuration that states one retention window; a configuration that
  states none, or two, is the case the runner has to refuse.
  */
    readonly clickhouseConfiguration?: string;
    /**
  Optional TSV rows returned for ClickHouse system log discovery.
  */
    readonly systemLogRows?: string;
    /**
  Optional bash snippet run instead of verify-deployed-usage.ts.
  */
    readonly verifyScript?: string;
}

interface RunResult {
    readonly status: number;
    readonly output: string;
    readonly composeCalls: number;
}

/**
Run the real runner against a stubbed stack.

The runner is spawned asynchronously, so that independent scenarios can run at
the same time. Every scenario owns its own throwaway root, its own stubbed
PATH, and its own state directory, so no scenario can observe another one.
*/
function runUp(fixture: Fixture, options: RunOptions = {}): Promise<RunResult> {
    // The readiness deadlines are generous, because a scenario that must see a
    // healthy stack may not fail just because the machine was busy when the
    // runner probed it. The one scenario whose readiness has to fail keeps the
    // short deadline, so it does not spend the whole budget on a stack that
    // will never answer.
    const readinessTimeout = options.readiness === false ? "2" : "30";
    return new Promise((resolve, reject) => {
        const child = spawn("bash", [join(fixture.root, "scripts", "openlit", "up.sh")], {
            env: {
                ...process.env,
                PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
                REPO_ROOT: fixture.root,
                CODEX_HOME: fixture.codexHome,
                AUTODEV_OPENLIT_ENV_FILE: join(fixture.root, "config", "openlit", "openlit.env"),
                AUTODEV_OPENLIT_COMPOSE_FILE: join(fixture.root, "config", "openlit", "docker-compose.yml"),
                AUTODEV_OPENLIT_SECRET_FILE: join(fixture.codexHome, "openlit-secrets.env"),
                AUTODEV_OPENLIT_LOCK_FILE: join(fixture.codexHome, "openlit-patched.lock"),
                AUTODEV_OPENLIT_OTLP_KEY_FILE: join(fixture.codexHome, "openlit-otlp-api-key"),
                STUB_STATE_DIR: fixture.state,
                STUB_IMAGE_ID: IMAGE_ID,
                STUB_COMPOSE_FAILURES: String(options.composeFailures ?? 0),
                STUB_COMPOSE_ERROR: options.composeError ?? ENGINE_TIMEOUT_COMPOSE_ERROR,
                ...(options.systemLogRows !== undefined && {
                    STUB_SYSTEM_LOG_ROWS: options.systemLogRows
                }),
                ...(options.verifyScript !== undefined && {
                    STUB_VERIFY_SCRIPT: join(fixture.state, "verify-stub.sh")
                }),
                AUTODEV_OPENLIT_COMPOSE_ATTEMPTS: "3",
                AUTODEV_OPENLIT_COMPOSE_RETRY_DELAY_SECONDS: "0",
                AUTODEV_OPENLIT_ENGINE_TIMEOUT_SECONDS: "1",
                AUTODEV_OPENLIT_CLICKHOUSE_TIMEOUT_SECONDS: readinessTimeout,
                AUTODEV_OPENLIT_HTTP_TIMEOUT_SECONDS: readinessTimeout,
                AUTODEV_OPENLIT_USAGE_VERIFY_TIMEOUT_SECONDS: "60"
            },
            stdio: ["ignore", "pipe", "pipe"]
        });
        let stdout = "";
        let stderr = "";
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => {
            try {
                const composeCalls = Number(readFileSync(join(fixture.state, "compose-calls"), "utf8").trim() || "0");
                resolve({
                    status: code ?? -1,
                    output: `${stdout}${stderr}`,
                    composeCalls
                });
            } catch (error) {
                reject(error);
            }
        });
    });
}

async function withFixture(options: RunOptions, body: (fixture: Fixture, result: RunResult) => void | Promise<void>): Promise<void> {
    const fixture = createFixture();
    try {
        if (options.engineResponsive === false) writeFileSync(join(fixture.state, "engine-down"), "");
        if (options.readiness === false) writeFileSync(join(fixture.state, "readiness-down"), "");
        if (options.publishedPortUnreachable === true) writeFileSync(join(fixture.state, "port-down"), "");
        if (options.unhealthyOpenlit === true) writeFileSync(join(fixture.state, "unhealthy-openlit"), "");
        if (options.verifyScript !== undefined) {
            writeExecutable(join(fixture.state, "verify-stub.sh"), options.verifyScript);
        }
        if (options.clickhouseConfiguration !== undefined)
            writeFileSync(join(fixture.root, "config", "openlit", "assets", "clickhouse-config.xml"), options.clickhouseConfiguration);
        await body(fixture, await runUp(fixture, options));
    } finally {
        for (const directory of [fixture.root, fixture.codexHome, fixture.bin, fixture.state]) {
            rmSync(directory, { recursive: true, force: true });
        }
    }
}

describe("the OpenLIT runner converges on a stubbed stack", { concurrency: 4 }, () => {
    it("the OpenLIT runner retries a Docker Engine that stops answering", async () => {
        await withFixture({ composeFailures: 1 }, (fixture, result) => {
            assert.equal(result.status, 0, result.output);
            assert.equal(result.composeCalls, 2, "the runner must try again after the Engine misses a deadline");
            assert.match(
                result.output,
                /the OpenLIT stack did not start; waiting for the Docker Engine and the stack to recover and retrying/u,
                "the runner must name the retry and its cause"
            );
            assert.match(result.output, /OpenLIT HTTP and ClickHouse are ready/u);
        });
    });

    it("the OpenLIT runner retries a dependency that was recorded unhealthy", async () => {
        await withFixture({ composeFailures: 1, composeError: UNHEALTHY_DEPENDENCY_COMPOSE_ERROR }, (fixture, result) => {
            assert.equal(result.status, 0, result.output);
            assert.equal(result.composeCalls, 2, "an unhealthy dependency is a timing verdict, so the runner tries again");
            assert.match(result.output, /OpenLIT HTTP and ClickHouse are ready/u);
        });
    });

    it("the OpenLIT runner decides success on readiness, not on Compose's exit code", async () => {
        await withFixture({ composeFailures: 5, readiness: true }, (_fixture, result) => {
            assert.equal(result.status, 0, "a stack that serves is up even when Compose could not confirm it");
            assert.match(result.output, /OpenLIT HTTP and ClickHouse are ready/u);
        });
    });

    it("the OpenLIT runner accepts ClickHouse answering in the container", async () => {
        await withFixture({ publishedPortUnreachable: true }, (_fixture, result) => {
            assert.equal(result.status, 0, "a starved port forwarder must not fail a ClickHouse that is serving");
            assert.match(result.output, /OpenLIT HTTP and ClickHouse are ready/u);
        });
    });

    it("the OpenLIT runner fails a Compose failure that no retry can fix", async () => {
        await withFixture({ composeFailures: 5, composeError: DETERMINISTIC_COMPOSE_ERROR }, (_fixture, result) => {
            assert.notEqual(result.status, 0);
            assert.equal(result.composeCalls, 1, "a deterministic Compose failure must not be retried");
            assert.match(result.output, /docker compose could not start the OpenLIT stack/u);
        });
    });

    it("the OpenLIT runner reports an unresponsive Engine instead of an API version", async () => {
        await withFixture(
            {
                composeFailures: 5,
                engineResponsive: false,
                readiness: false
            },
            (_fixture, result) => {
                assert.notEqual(result.status, 0);
                assert.match(
                    result.output,
                    /docker compose could not start the OpenLIT stack after \d+ attempts/u,
                    "the failure must name the attempts it made"
                );
                assert.match(result.output, /the version is not the problem/u, "the failure must steer the reader away from the API-version hint");
            }
        );
    });

    it("the OpenLIT runner bounds the retention of every diagnostic log it finds", async () => {
        await withFixture({}, (fixture, result) => {
            assert.equal(result.status, 0, result.output);
            const statements = readFileSync(join(fixture.state, "retention-statements.sql"), "utf8");
            for (const table of ["processors_profile_log", "query_log", "trace_log"]) {
                assert.match(
                    statements,
                    new RegExp(String.raw`ALTER TABLE system\.${table} MODIFY TTL event_date \+ INTERVAL 604800 SECOND;`, "u"),
                    `the retention must be applied to ${table}`
                );
            }
        });
    });

    it("the ClickHouse configuration states one retention window for the diagnostic logs", async () => {
        const config = readFileSync(join(repositoryRoot, "config", "openlit", "assets", "clickhouse-config.xml"), "utf8");
        const windows = new Set(Array.from(config.matchAll(/<table_ttl>(\d+)<\/table_ttl>/gu), (match) => match[1]));
        assert.equal(windows.size, 1, "the runner can only apply one window, so the configuration must name one");
    });

    it("the ClickHouse user profile stops the diagnostic logs from growing without bound", async () => {
        const users = readFileSync(join(repositoryRoot, "config", "openlit", "assets", "clickhouse-users.xml"), "utf8");
        assert.match(
            users,
            /<log_processors_profiles>0<\/log_processors_profiles>/u,
            "processor profiles are a row per processor per query and nothing reads them"
        );
        assert.match(
            users,
            /<log_queries_min_query_duration_ms>\d+<\/log_queries_min_query_duration_ms>/u,
            "the console's own fast widget queries must not all reach the query log"
        );
        assert.match(users, /<max_threads>2<\/max_threads>/u, "per-query ClickHouse threads must match the 2-CPU container budget");

        const compose = readFileSync(join(repositoryRoot, "config", "openlit", "docker-compose.yml"), "utf8");
        assert.match(
            compose,
            /clickhouse-users\.xml:\/etc\/clickhouse-server\/users\.d\/autodev\.xml:ro/u,
            "the user profile has to be mounted for the settings to take effect"
        );
    });

    it("the OpenLIT runner refuses a configuration that states no retention window", async () => {
        await withFixture({ clickhouseConfiguration: "<clickhouse>\n</clickhouse>\n" }, (_fixture, result) => {
            assert.notEqual(result.status, 0);
            assert.match(result.output, /must state exactly one retention window/u, "the failure must say the configuration is the cause");
        });
    });

    it("the OpenLIT runner restarts an already-running unhealthy openlit container", async () => {
        await withFixture({ unhealthyOpenlit: true }, (fixture, result) => {
            assert.equal(result.status, 0, result.output);
            assert.match(result.output, /Restarting unhealthy openlit container/u);
            assert.equal(readFileSync(join(fixture.state, "restarts"), "utf8").trim(), "openlit");
        });
    });

    it("the OpenLIT runner refuses a configuration that states two retention windows", async () => {
        await withFixture(
            {
                clickhouseConfiguration:
                    "<clickhouse>\n    <query_log>\n        <table_ttl>604800</table_ttl>\n    </query_log>\n    <trace_log>\n        <table_ttl>86400</table_ttl>\n    </trace_log>\n</clickhouse>\n"
            },
            (_fixture, result) => {
                assert.notEqual(result.status, 0);
                assert.match(result.output, /must state exactly one retention window/u, "the failure must say the configuration is the cause");
            }
        );
    });

    it("the OpenLIT runner skips ALTER TABLE when diagnostic logs already declare the configured TTL", async () => {
        await withFixture(
            {
                systemLogRows: ["processors_profile_log\t1", "query_log\t1", "trace_log\t1"].join("\n")
            },
            (fixture, result) => {
                assert.equal(result.status, 0, result.output);
                assert.match(result.output, /Diagnostic log retention is already bounded \(3 tables\)/u);
                assert.equal(
                    existsSync(join(fixture.state, "retention-statements.sql")),
                    false,
                    "up.sh must not invoke clickhouse-client --queries-file when all tables are bounded"
                );
            }
        );

        await withFixture(
            {
                systemLogRows: ["processors_profile_log\t1", "query_log\t0", "trace_log\t1"].join("\n")
            },
            (fixture, result) => {
                assert.equal(result.status, 0, result.output);
                const statements = readFileSync(join(fixture.state, "retention-statements.sql"), "utf8");
                assert.doesNotMatch(statements, /processors_profile_log|trace_log/u);
                assert.match(statements, /ALTER TABLE system\.query_log MODIFY TTL event_date \+ INTERVAL 604800 SECOND;/u);
            }
        );
    });

    it("the OpenLIT runner retries temporary Usage verification failures (exit 75) and fails fast on permanent errors", async () => {
        await withFixture(
            {
                verifyScript: `#!/usr/bin/env bash
count_file="$STUB_STATE_DIR/verify-calls"
calls=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
printf '%s' "$calls" > "$count_file"
if [[ "$calls" -eq 1 ]]; then
  exit 75
fi
exit 0
`
            },
            (fixture, result) => {
                assert.equal(result.status, 0, result.output);
                assert.equal(readFileSync(join(fixture.state, "verify-calls"), "utf8").trim(), "2", "exit 75 (EX_TEMPFAIL) must trigger a retry");
                assert.match(result.output, /Usage API did not answer yet; retrying contract verification/u);
            }
        );

        await withFixture(
            {
                verifyScript: `#!/usr/bin/env bash
count_file="$STUB_STATE_DIR/verify-calls"
calls=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
printf '%s' "$calls" > "$count_file"
exit 1
`
            },
            (fixture, result) => {
                assert.equal(result.status, 1);
                assert.equal(
                    readFileSync(join(fixture.state, "verify-calls"), "utf8").trim(),
                    "1",
                    "permanent contract verification errors must not be retried"
                );
            }
        );
    });
});
