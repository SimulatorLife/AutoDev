/**
The version of the CLI that serves each provider.

A provider is served by a CLI, and the CLI's release is the first thing an
operator needs when a provider behaves differently than it used to: a
release note names a version, and a bug report needs one. The Runtime
already knows which CLI serves which provider -- it spawns them -- so the
version is read from the same binary the bridge would run, and the number
the Console shows is the number in use.

The reading is off the request path. A version does not change while a
request is in flight, and spawning a process per page view would make the
page wait on six CLIs to answer a question about six numbers. The service
refreshes in the background and the Control API answers from the snapshot
it holds.
*/

import { ANTIGRAVITY_PROVIDERS, type ControlApiProviderCliVersion, type ControlApiProviderVersionsResponse } from "@simulatorlife/autodev-core";
import {
    findAgyBinary,
    findClaudeBinary,
    findCodexBinary,
    findCopilotBinary,
    findMcodeBinary,
    findOpencliCommand,
    runtimeNodePath
} from "@simulatorlife/autodev-runtime/shared/executables";
import { execa } from "execa";

import { settledWithin } from "../shared/bounded-wait.ts";

/**
How long a CLI gets to answer `--version`.

A version print is a start, a read and an exit: the observed commands take
well under a second. The bound is generous because it is the *slow* case
that matters -- a CLI that has to warm something up before it prints -- and
because a version is not worth a stalled page load.
*/
const CLI_VERSION_TIMEOUT_MS = 5000;
/**
The bound on combined stdout and stderr before a CLI's output is refused.
*/
const MAX_VERSION_OUTPUT_BYTES = 8 * 1024;
/**
How often the versions are read again.

A CLI is upgraded by a person, rarely, and the operator finds out from a
release note rather than from a poll. Ten minutes is short enough that an
upgraded CLI is visible within a working session and long enough that the
refresh costs six process starts an hour.
*/
const CLI_VERSION_REFRESH_INTERVAL_MS = 10 * 60_000;
/**
How long a stopped service waits for its cancelled probe to settle.
*/
const CLI_VERSION_SETTLE_MS = 2000;
/**
A version, as the CLIs that serve providers print them.

The CLIs do not agree on a shape: `claude --version` prints
`2.1.280 (Claude Code)`, `codex --version` prints `codex-cli 0.154.0`, and
`agy --version` prints `1.5.3`. The first dotted number in the output is
the version in every one of them, so the parser reads that rather than
demanding one shape and reporting the rest as unreadable.
*/
const VERSION_PATTERN = /\d+\.\d+/u;

/**
The patch number, read only where major.minor ends.
*/
const VERSION_PATCH_PATTERN = /\.\d+/uy;

/**
A pre-release or build suffix, read only where the version number ends.
*/
const VERSION_SUFFIX_PATTERN = /[-+][0-9A-Za-z.-]+/uy;

/**
How one provider's CLI is run.

`command` is the name an operator would type, which is what the Console
shows beside the version. `program` and `args` are what is actually
executed: opencli is a package dependency rather than a global install, so
it runs as the current Node with the package's entry point.
*/
export interface ProviderCliCommand {
    readonly command: string;
    readonly program: string;
    readonly args: readonly string[];
}

/**
The CLIs that serve providers, and how each one is found.
*/
interface ProviderCliDefinition {
    /**
  The name an operator would type.
  */
    readonly command: string;
    /**
  The provider's name in the product.
  */
    readonly label: string;
    /**
  Where the CLI is, or null when it is not installed.
  */
    readonly locate: (environment: NodeJS.ProcessEnv) => ProviderCliCommand | null;
}

function located(command: string, program: string, arguments_: readonly string[] = []): ProviderCliCommand {
    return { command, program, args: arguments_ };
}

/**
The Codex CLI, which is resolved by the shared lookup the role bridge uses.
A CLI that is not installed, and a `CODEX_BIN` that names something
unusable, are both facts to report rather than errors to throw while the
page is being built.
*/
function locateCodex(environment: NodeJS.ProcessEnv): ProviderCliCommand | null {
    try {
        const binary = findCodexBinary(environment);
        return binary ? located("codex", binary) : null;
    } catch {
        return null;
    }
}

const PROVIDER_CLIS: Readonly<Record<string, ProviderCliDefinition>> = {
    claude: {
        command: "claude",
        label: "Claude Code",
        locate: (environment) => {
            const binary = findClaudeBinary(environment);
            return binary ? located("claude", binary) : null;
        }
    },
    codex: {
        command: "codex",
        label: "Codex",
        locate: locateCodex
    },
    // The Antigravity providers are all served by the one `agy` CLI.
    ...Object.fromEntries(
        ANTIGRAVITY_PROVIDERS.map((provider) => [
            provider,
            {
                command: "agy",
                label: "Antigravity",
                locate: locateAgy
            } satisfies ProviderCliDefinition
        ])
    ),
    minimax: {
        command: "mcode",
        label: "MiniMax",
        locate: (environment) => {
            const binary = findMcodeBinary(environment);
            return binary ? located("mcode", binary) : null;
        }
    },
    copilot: {
        command: "copilot",
        label: "Copilot",
        locate: (environment) => {
            const binary = findCopilotBinary(environment);
            return binary ? located("copilot", binary) : null;
        }
    },
    "opencli-chatgpt": {
        command: "opencli",
        label: "opencli",
        locate: locateOpencli
    },
    "opencli-gemini": {
        command: "opencli",
        label: "opencli",
        locate: locateOpencli
    }
};

function locateAgy(environment: NodeJS.ProcessEnv): ProviderCliCommand | null {
    const binary = findAgyBinary(environment);
    return binary ? located("agy", binary) : null;
}

/**
opencli is a package dependency rather than a global install, so it runs
as the current Node with the package's entry point. The version it prints
is the version the lockfile pins, which is the version the bridge talks to
its daemon with.
*/
function locateOpencli(environment: NodeJS.ProcessEnv): ProviderCliCommand | null {
    const command = findOpencliCommand(environment);
    if (!command) return null;
    return located("opencli", command.command, command.args);
}

/**
The name of the CLI that serves a provider, or null when the provider has
no CLI.

The name is known whether or not the CLI is installed: an operator asking
"which CLI serves this provider" is answered by the name, and a provider
whose CLI is missing is still served by that CLI in every sense but the
one where it is on this machine.
*/
export function providerCliName(provider: string): string | null {
    return PROVIDER_CLIS[provider]?.command ?? null;
}

/**
The CLI a provider is served by, or null when the provider has no CLI or
the CLI is not installed.
*/
export function providerCliCommand(provider: string, environment: NodeJS.ProcessEnv = process.env): ProviderCliCommand | null {
    return PROVIDER_CLIS[provider]?.locate(environment) ?? null;
}

/**
The version in a CLI's output, or null when the output carries none.

The first dotted number is the version in every CLI that serves a
provider, and taking the first one matters: `agy --version` prints only a
number, while `claude --version` prints the number and then the product
name in parentheses.
*/
export function parseCliVersion(output: string): string | null {
    const match = VERSION_PATTERN.exec(output);
    if (!match) return null;
    let version = match[0];
    for (const pattern of [VERSION_PATCH_PATTERN, VERSION_SUFFIX_PATTERN]) {
        pattern.lastIndex = match.index + version.length;
        const part = pattern.exec(output);
        if (part) version += part[0];
    }
    return version;
}

/**
The outcome of reading one CLI's version.
*/
export type CliVersionCapture = { readonly ok: true; readonly version: string } | { readonly ok: false; readonly reason: string };

/**
Read one CLI's version.

The read is bounded twice over: the CLI has a deadline, and its output has
a size bound. A CLI that hangs on `--version` would otherwise leave the
refresh waiting forever, and one that prints without end would fill the
Runtime's memory with a version string. Execa owns the subprocess lifecycle;
this function only translates its result into the provider-version contract.
*/
export async function captureCliVersion(
    command: ProviderCliCommand,
    timeoutMs: number = CLI_VERSION_TIMEOUT_MS,
    environment?: NodeJS.ProcessEnv,
    signal?: AbortSignal
): Promise<CliVersionCapture> {
    let outputBytes = 0;
    let isExceededOutputBound = false;
    let result;
    try {
        const subprocess = execa(command.program, [...command.args, "--version"], {
            stdio: ["ignore", "pipe", "pipe"],
            all: true,
            encoding: "buffer",
            maxBuffer: { all: MAX_VERSION_OUTPUT_BYTES },
            timeout: timeoutMs,
            forceKillAfterDelay: 250,
            reject: false,
            ...(signal !== undefined && { cancelSignal: signal }),
            env: {
                ...(environment ?? process.env),
                PATH: runtimeNodePath(environment ?? process.env),
                ...(command.command === "agy" && {
                    AGY_CLI_DISABLE_AUTO_UPDATE: "true"
                })
            },
            extendEnv: false
        });
        // Execa applies maxBuffer to stdout and stderr separately. Preserve the
        // existing combined bound when a CLI splits its output across both.
        subprocess.all?.on("data", (chunk: Uint8Array) => {
            outputBytes += chunk.length;
            if (isExceededOutputBound || !(outputBytes > MAX_VERSION_OUTPUT_BYTES)) {
                return;
            }

            isExceededOutputBound = true;
            subprocess.kill();
        });
        result = await subprocess;
    } catch {
        return {
            ok: false,
            reason: `The ${command.command} CLI could not be started.`
        };
    }

    if (result.isCanceled) {
        return {
            ok: false,
            reason: `Reading the ${command.command} CLI's version was cancelled.`
        };
    }
    if (result.timedOut) {
        return {
            ok: false,
            reason: `Reading the ${command.command} CLI's version timed out.`
        };
    }
    if (isExceededOutputBound || result.isMaxBuffer) {
        return {
            ok: false,
            reason: `The ${command.command} CLI's version output exceeded the size bound.`
        };
    }
    if (result.failed && result.exitCode === undefined && !result.isTerminated) {
        return {
            ok: false,
            reason: `The ${command.command} CLI could not be started.`
        };
    }

    const output = Buffer.from(result.all ?? []).toString("utf8");
    const version = parseCliVersion(output);
    if (version) return { ok: true, version };
    return {
        ok: false,
        reason:
            result.exitCode === 0
                ? `The ${command.command} CLI did not report a version.`
                : `The ${command.command} CLI exited with status ${String(result.exitCode ?? null)} without reporting a version.`
    };
}

export interface ProviderCliVersionOptions {
    readonly providerIds?: (() => readonly string[]) | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly now?: (() => Date) | undefined;
    readonly refreshIntervalMs?: number | undefined;
    readonly capture?: ((command: ProviderCliCommand, environment?: NodeJS.ProcessEnv) => Promise<CliVersionCapture>) | undefined;
    /**
  Where each provider's CLI is.
  
  The default is the shared lookup the bridges use. It is injectable so a
  test can say which CLI a provider has without installing one: the suite
  runs on machines that carry different CLIs, and a test that depended on
  what happened to be installed would fail for a reason that has nothing
  to do with the code under test.
  */
    readonly locate?: ((provider: string, environment: NodeJS.ProcessEnv) => ProviderCliCommand | null) | undefined;
}

/**
The versions this machine has, and the reasons it does not have them.

The snapshot is what the Control API answers from. Every provider gets an
entry, including the ones with no CLI and the ones whose CLI is missing:
"this provider is served by a CLI that is not installed" is an answer, and
leaving the provider out would make the page say nothing where it could
say that.
*/
export class ProviderCliVersionService {
    private readonly providerIds: () => readonly string[];
    private readonly env: NodeJS.ProcessEnv;
    private readonly now: () => Date;
    private readonly refreshIntervalMs: number;
    private readonly capture: (command: ProviderCliCommand, environment?: NodeJS.ProcessEnv) => Promise<CliVersionCapture>;
    private readonly locate: (provider: string, environment: NodeJS.ProcessEnv) => ProviderCliCommand | null;
    private readonly states = new Map<string, ControlApiProviderCliVersion>();
    private refreshTimer: ReturnType<typeof setInterval> | null = null;
    private refreshInFlight: Promise<void> | null = null;
    private stopped = false;
    /**
  The signal that stops a probe still running.

  A CLI that is asked for its version may still be installing itself or its
  own assets when the Runtime stops. Stopping the probe keeps that work from
  outliving the Runtime and writing into a home the Runtime is leaving.
  */
    private readonly cancellation = new AbortController();

    constructor(options: ProviderCliVersionOptions = {}) {
        this.providerIds = options.providerIds ?? (() => Object.keys(PROVIDER_CLIS));
        this.env = options.env ?? process.env;
        this.now = options.now ?? (() => new Date());
        this.refreshIntervalMs = options.refreshIntervalMs ?? CLI_VERSION_REFRESH_INTERVAL_MS;
        this.capture =
            options.capture ?? ((command, environment) => captureCliVersion(command, CLI_VERSION_TIMEOUT_MS, environment, this.cancellation.signal));
        this.locate = options.locate ?? ((provider, environment) => providerCliCommand(provider, environment));
        for (const provider of this.providerIds()) {
            this.states.set(provider, {
                status: "unavailable",
                kind: "not-readable",
                command: providerCliName(provider),
                reason: "The CLI version has not been read yet.",
                lastAttemptAt: null
            });
        }
    }

    /**
  The versions as the Control API reports them.
  */
    snapshot(): ControlApiProviderVersionsResponse {
        return {
            schema: "autodev-control-provider-versions-v1",
            source: "runtime-provider-cli-versions",
            providers: [...this.providerIds()].sort(PROVIDER_VERSION_COLLATOR.compare).map((provider) => ({
                provider,
                cli:
                    this.states.get(provider) ??
                    ({
                        status: "unavailable",
                        kind: "not-readable",
                        command: providerCliName(provider),
                        reason: "The CLI version has not been read yet.",
                        lastAttemptAt: null
                    } satisfies ControlApiProviderCliVersion)
            }))
        };
    }

    start(): void {
        if (this.stopped || this.refreshTimer !== null) return;
        void this.refresh();
        this.refreshTimer = setInterval(() => void this.refresh(), this.refreshIntervalMs);
        this.refreshTimer.unref();
    }

    stop(): void {
        this.stopped = true;
        if (this.refreshTimer !== null) clearInterval(this.refreshTimer);
        this.refreshTimer = null;
        // Stop the probe that is still running: the CLI it started must not
        // outlive the Runtime that asked it a question.
        this.cancellation.abort();
    }

    /**
  Wait for the refresh that is still running to settle.

  A stopped service has cancelled its probe, but the CLI only stops once the
  signal reaches it, so a caller that is leaving waits for the probe to
  settle rather than assuming the CLI is already gone.
  */
    async settled(): Promise<void> {
        const inFlight = this.refreshInFlight;
        if (!inFlight) return;
        await settledWithin(inFlight, CLI_VERSION_SETTLE_MS);
    }

    /**
  Read every provider's CLI version.
  
  One refresh at a time: a second refresh arriving while the first is
  still waiting on a slow CLI would read the same versions twice and race
  the first one's results into the snapshot.
  */
    refresh(): Promise<void> {
        if (this.stopped) return Promise.resolve();
        if (this.refreshInFlight) return this.refreshInFlight;
        this.refreshInFlight = this.readAll().finally(() => {
            this.refreshInFlight = null;
        });
        return this.refreshInFlight;
    }

    private async readAll(): Promise<void> {
        // Providers served by the same CLI (the Antigravity providers by `agy`,
        // the opencli sites by opencli) share one read of it per refresh.
        const captures = new Map<string, Promise<CliVersionCapture>>();
        const captureOnce = (command: ProviderCliCommand): Promise<CliVersionCapture> => {
            const key = JSON.stringify([command.program, ...command.args]);
            let capture = captures.get(key);
            if (!capture) {
                capture = this.capture(command, this.env);
                captures.set(key, capture);
            }
            return capture;
        };
        await Promise.all(
            this.providerIds().map(async (provider) => {
                const command = this.locate(provider, this.env);
                const attemptedAt = this.now().toISOString();
                if (!command) {
                    this.states.set(provider, {
                        status: "unavailable",
                        kind: "not-installed",
                        command: providerCliName(provider),
                        reason: this.notInstalledReason(provider),
                        lastAttemptAt: attemptedAt
                    });
                    return;
                }
                const capture = await captureOnce(command);
                this.states.set(
                    provider,
                    capture.ok
                        ? {
                              status: "observed",
                              command: command.command,
                              version: capture.version,
                              observedAt: attemptedAt
                          }
                        : {
                              status: "unavailable",
                              kind: "not-readable",
                              command: command.command,
                              reason: capture.reason,
                              lastAttemptAt: attemptedAt
                          }
                );
            })
        );
    }

    private notInstalledReason(provider: string): string {
        const definition = PROVIDER_CLIS[provider];
        if (!definition) {
            return "This provider is not served by a local CLI.";
        }
        return `The ${definition.label} CLI (${definition.command}) is not installed.`;
    }
}

const PROVIDER_VERSION_COLLATOR = new Intl.Collator();

export function createProviderCliVersionService(options: ProviderCliVersionOptions = {}): ProviderCliVersionService {
    return new ProviderCliVersionService(options);
}
