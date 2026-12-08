/**
The context compactions an ACP agent reports.

ACP v1 defines a compaction contract. The client advertises the
`session.compaction` capability, and the agent then reports every compaction
it runs as an upsert keyed by an id it owns, carrying the compaction's
lifecycle status, and optionally a summary delivered in chunks.

The agent owns the context it compacts; the Runtime routes the turn. A
compaction is therefore an observation and not a routed request: the Runtime
learns of it from the agent's own report and publishes what the agent said
about it. It never infers a compaction that was not reported, and it never
routes one.

The collector keeps the state of one session's compactions, because a
compaction may outlive the turn that observed it: the agent reports the
compaction's beginning in one turn and its completion in another.
*/

import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";

/**
The session updates that carry a compaction report.
*/
export type AcpCompactionUpdate = Extract<
    SessionUpdate,
    { sessionUpdate: "compaction_update" | "compaction_summary_chunk" }
>;

/**
How a compaction ended.

The agent owns this vocabulary: "completed" is a compaction that ran, and
"failed" and "cancelled" are compactions that did not. A compaction the agent
never finished reporting is not one of these: it has no terminal status yet,
and the Runtime does not invent one.
*/
export type AcpCompactionTerminalStatus = "completed" | "failed" | "cancelled";

/**
One compaction the agent reported, as the Runtime observed it.
*/
export interface AcpCompactionObservation {
    /**
  The agent's own id for the compaction.
  */
    readonly compactionId: string;
    /**
  How the compaction ended.
  */
    readonly status: AcpCompactionTerminalStatus;
    /**
  When the Runtime first saw the compaction, in epoch milliseconds.
  */
    readonly startedAtMs: number;
    /**
  When the agent reported the compaction's terminal status, in epoch
  milliseconds.
  */
    readonly endedAtMs: number;
    /**
  The size of the summary the agent reported, in characters, or null when the
  agent reported no summary. The summary itself is the agent's own context and
  is never carried.
  */
    readonly summaryChars: number | null;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set<AcpCompactionTerminalStatus>([
    "completed",
    "failed",
    "cancelled"
]);

/**
The compaction the collector is still following.
*/
interface KnownCompaction {
    readonly compactionId: string;
    readonly startedAtMs: number;
    summaryChars: number | null;
    /**
  Whether the compaction has already been reported as ended.
  */
    published: boolean;
}

/**
The characters a content block contributes to a summary's size.

Only text is counted: an image or a resource contributes no characters, but its
presence still means a summary was reported.
*/
function contentBlockChars(block: ContentBlock | null | undefined): number {
    if (!block || block.type !== "text") return 0;
    return typeof block.text === "string" ? block.text.length : 0;
}

/**
The size of the summary an upsert reports.

The summary has patch semantics: an omitted summary leaves the known size
unchanged, a null or an empty summary clears it, and a concrete summary
replaces it.
*/
function compactionSummaryChars(
    summary: readonly ContentBlock[] | null | undefined,
    previous: number | null
): number | null {
    if (summary === undefined) return previous;
    if (summary === null || summary.length === 0) return null;
    let total = 0;
    for (const block of summary) total += contentBlockChars(block);
    return total;
}

/**
The compactions one ACP session reported.

The collector is the single owner of a session's compaction state: it applies
the protocol's upsert and patch semantics, and it reports a compaction exactly
once, when the agent says how it ended.
*/
export class AcpCompactionCollector {
    private readonly known = new Map<string, KnownCompaction>();
    private readonly now: () => number;

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    private observeUpsert(update: Extract<SessionUpdate, { sessionUpdate: "compaction_update" }>): AcpCompactionObservation | null {
        const compactionId = update.compactionId;
        if (typeof compactionId !== "string" || compactionId.length === 0) return null;
        const known = this.known.get(compactionId);
        const startedAtMs = known?.startedAtMs ?? this.now();
        const summaryChars = compactionSummaryChars(update.summary, known?.summaryChars ?? null);
        const entry: KnownCompaction = {
            compactionId,
            startedAtMs,
            summaryChars,
            published: known?.published ?? false
        };
        this.known.set(compactionId, entry);
        const status = update.status;
        // A compaction is reported once. An agent that repeats its terminal
        // status does not make a second compaction.
        if (typeof status !== "string" || !TERMINAL_STATUSES.has(status) || entry.published) return null;
        entry.published = true;
        return {
            compactionId,
            status: status as AcpCompactionTerminalStatus,
            startedAtMs,
            endedAtMs: this.now(),
            summaryChars
        };
    }

    private observeSummaryChunk(update: Extract<SessionUpdate, { sessionUpdate: "compaction_summary_chunk" }>): AcpCompactionObservation | null {
        const compactionId = update.compactionId;
        if (typeof compactionId !== "string" || compactionId.length === 0) return null;
        const known = this.known.get(compactionId);
        const startedAtMs = known?.startedAtMs ?? this.now();
        const summaryChars = (known?.summaryChars ?? 0) + contentBlockChars(update.content);
        this.known.set(compactionId, {
            compactionId,
            startedAtMs,
            summaryChars,
            published: known?.published ?? false
        });
        return null;
    }

    /**
  Apply one compaction report and return the observation it completed, or
  null when the report did not finish a compaction.
  */
    observe(update: AcpCompactionUpdate): AcpCompactionObservation | null {
        if (update.sessionUpdate === "compaction_update") return this.observeUpsert(update);
        return this.observeSummaryChunk(update);
    }
}
