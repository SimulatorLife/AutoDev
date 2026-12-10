/**
The Runtime's qualification layer: the checks that observe an installed
AutoDev, the runner that binds their verdicts to a generation, and the journal
that makes an interrupted run resumable.

The layer sits above the platform, router and MCP layers because a
qualification answer is about the installed system as a whole: the gateway
service is the platform's, the routing policy and recovery evidence are the
router's, and the Commands leases and goal records are the MCP layer's. It
reads those owners; it never reimplements them and never owns their state.

Every check here is read-only. Qualification observes the installation, the
running services and the retained evidence. It never installs, restarts,
cuts over, or writes a setting, because a report that changed the system it
reports on cannot be evidence about it.
*/
import type { QualificationArea, QualificationStatus } from "@simulatorlife/autodev-core";

/**
Everything a check may observe.
*/
export interface QualificationContext {
    /**
  The install target: `$CODEX_HOME`, where the runtime generations, the
  ingress sockets, the gateway state and the run journals live.
    */
    readonly codexHome: string;
    /**
  The operator's home directory, where the managed services and the browser
  bridge are installed.
    */
    readonly home: string;
    /**
  The AutoDev state home, where this layer records the run journal.
    */
    readonly stateHome: string;
    /**
  The Runtime source root, where the canonical configuration lives.
    */
    readonly repositoryRoot: string;
    readonly environment: NodeJS.ProcessEnv;
    /**
  The host platform. A capability the host has no supported native mechanism
  for is `unsupported`, never `failed`.
    */
    readonly platform: NodeJS.Platform;
    /**
  The runtime generation every observation of this run is bound to.
    */
    readonly generation: string;
    readonly now: () => Date;
}

/**
What one check concluded.

`detail` says what was observed. `remediation` says what the operator can do
about it, and is only meaningful for a verdict that is not `passed`.
*/
export interface QualificationOutcome {
    readonly status: QualificationStatus;
    readonly detail?: string;
    readonly remediation?: string;
}

/**
One capability a qualification run observes.

The `id` is the check's stable identity across runs. It is the key a
resumed run reuses, so it names the capability rather than the moment it was
observed.

A check that reads files and retained evidence answers synchronously, and one
that asks a service answers with a promise. The contract accepts either, so a
synchronous check does not have to declare itself asynchronous.
*/
export interface QualificationCheck {
    readonly id: string;
    readonly area: QualificationArea;
    readonly title: string;
    run(context: QualificationContext): QualificationOutcome | Promise<QualificationOutcome>;
}

/**
The capability was observed working.
*/
export function passed(detail?: string): QualificationOutcome {
    return detail === undefined ? { status: "passed" } : { status: "passed", detail };
}

/**
The capability was observed and it is broken.
*/
export function failed(detail: string, remediation?: string): QualificationOutcome {
    return remediation === undefined ? { status: "failed", detail } : { status: "failed", detail, remediation };
}

/**
The capability could not be observed because something it depends on is
missing or not answering.
*/
export function blocked(detail: string, remediation?: string): QualificationOutcome {
    return remediation === undefined ? { status: "blocked", detail } : { status: "blocked", detail, remediation };
}

/**
This host has no supported native mechanism for the capability.
*/
export function unsupported(detail: string): QualificationOutcome {
    return { status: "unsupported", detail };
}

/**
No evidence was produced.
*/
export function untested(detail: string): QualificationOutcome {
    return { status: "untested", detail };
}
