/** Local operator-only recovery for journals predating executor receipts.
 * This is deliberately not an MCP or coordinator RPC.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { writeLine } from "../shared/output.ts";
import { hasXacpxCoordinatorJournal, openXacpxCoordinatorJournal } from "../xacpx/coordinator-journal.ts";
import { unsupportedChoice } from "./command-choice.ts";

export const XACPX_RECOVERY_COMMANDS = ["inspect", "reconcile"] as const;

export function dispatchXacpxRecoveryCommand(
  command: string, args: readonly string[], root = path.join(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex"), "run", "xacpx-coordinators")
): number {
  if (command !== "inspect" && command !== "reconcile")
    throw unsupportedChoice("xacpx recovery command", command, XACPX_RECOVERY_COMMANDS);
  const [session, workspace, digest, evidence] = args;
  if (!session || !workspace || !path.isAbsolute(workspace) ||
      (command === "inspect" ? args.length !== 2 : args.length !== 4 || !digest || !evidence?.trim()))
    throw new ConfigError("xacpx recovery requires <coordinator-session> <absolute-workspace>; reconcile also requires <checkpoint-digest> <verified-cleanup-evidence>.");
  if (!hasXacpxCoordinatorJournal(root, session))
    throw new ConfigError("No existing journal for that coordinator.");
  // The exclusive journal lease prevents a concurrent Router owner from
  // racing either the inspection or the attestation.
  const journal = openXacpxCoordinatorJournal(root, session, workspace);
  try {
    const snapshot = journal.previous;
    if (!snapshot) throw new ConfigError("No coordinator checkpoint.");
    const currentDigest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const legacyDirty = snapshot.mayHaveExecuted && snapshot.recoveryTickets === undefined;
    const terminal = snapshot.tasks.every((task) => ["completed", "failed", "cancelled"].includes(task.status)) &&
      snapshot.peers.every((peer) => !["running", "needs_confirmation"].includes(peer.status));
    if (command === "inspect") {
      writeLine(JSON.stringify({
        coordinatorSession: session, workspace: snapshot.workspaceRoot, checkpointDigest: currentDigest,
        legacyDirty, terminal, recoveryTickets: snapshot.recoveryTickets?.length ?? null,
        tasks: snapshot.tasks.map(({ taskId, status, workerSession }) => ({ taskId, status, workerSession }))
      }, null, 2));
      return 0;
    }
    if (!legacyDirty || !terminal || digest !== currentDigest)
      throw new ConfigError("Only the exact inspected, terminal, legacy dirty checkpoint can be reconciled by operator attestation.");
    // No automated inference from terminal task statuses. The local operator
    // must independently establish predecessor/descendant and external turn
    // settlement and record their evidence; preserve every historical result.
    journal.recordOperatorReconciliation(currentDigest, evidence!);
    journal.save({ ...snapshot, mayHaveExecuted: false, recoveryTickets: [] });
    writeLine("Legacy coordinator reconciled by recorded operator attestation; no task replayed.");
    return 0;
  } finally {
    journal.close();
  }
}
