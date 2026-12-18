/**
The execution reason a delegated turn ended.

A delegation's failure is not one thing. The session may never have opened,
the executor's cleanup may be unverifiable, the turn may have run and not
finished, or the delegation may have been cancelled. The kind names the
reason so that a reader -- the goal that is waiting on the delegation, the
operator reading the journal -- can tell a delegation that never started
from one whose outcome was left uncertain.

Every transport classifies its own refusals structurally: an ACP session that
could not open or whose configuration was refused is a startup failure, and
an OpenCLI turn the browser owner refused before admitting it is a startup
failure too. No failure is classified by matching its message.
*/
import { OpencliRoleTurnRejected } from "../providers/opencli-role.ts";
import { OpencliCommandError } from "../providers/opencli-turn.ts";
import { AcpConfigRejected, AcpSessionCleanupFailure, AcpStartupRejected, AcpTurnFailure } from "./acp-errors.ts";
import { ExecutorStartFailure } from "./executor-supervisor.ts";
import type { XacpxTaskFailureKind } from "./orchestration-contracts.ts";

const OPENCLI_CANCELLED_CODE = "CANCELLED";
const OPENCLI_REJECTED_BEFORE_START = "rejected_before_start";

/**
The kind of an OpenCLI turn failure, from the browser owner's own
settlement report.

A refusal before admission means no browser turn was submitted. An
unsettled failure means the owner never confirmed the subprocess exited, so
the outcome is uncertain. Every other failure is a turn that ran and did
not finish.
*/
function opencliFailureKind(error: OpencliCommandError): XacpxTaskFailureKind {
    if (error.code === OPENCLI_CANCELLED_CODE) return "cancelled";
    // A definitive refusal: the owner admitted no browser turn at all.
    if (error instanceof OpencliRoleTurnRejected || error.settlementReason === OPENCLI_REJECTED_BEFORE_START) return "startup";
    if (error.settled === false) return "cleanup";
    return "turn";
}

/**
The execution reason a failed delegation carries, or null when the failure
was not classified.
*/
export function delegatedFailureKind(error: unknown): XacpxTaskFailureKind | null {
    if (error instanceof AcpStartupRejected || error instanceof AcpConfigRejected) return "startup";
    if (error instanceof AcpSessionCleanupFailure) return "cleanup";
    if (error instanceof ExecutorStartFailure) return "startup";
    if (error instanceof AcpTurnFailure) return "turn";
    if (error instanceof OpencliCommandError) return opencliFailureKind(error);
    return null;
}
