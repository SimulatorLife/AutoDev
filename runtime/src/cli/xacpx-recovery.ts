/** Local operator-only recovery. Live requests go through the private
 * authenticated ingress management socket, never an MCP or coordinator RPC.
 */
import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import {
  ingressControlSocketPath,
  readIngressControlSecret
} from "@simulatorlife/autodev-runtime/platform";

import { writeLine } from "../shared/output.ts";
import { requestLiveXacpxRecovery } from "../shared/router-ingress-client.ts";
import {
  hasXacpxCoordinatorJournal,
  inspectCoordinatorCheckpoint,
  openXacpxCoordinatorJournal,
  operatorRecoveryRequestSchema,
  reconcileCoordinatorCheckpoint
} from "../xacpx/coordinator-journal.ts";
import { unsupportedChoice } from "./command-choice.ts";

export const XACPX_RECOVERY_COMMANDS = ["inspect", "reconcile", "inspect-live", "reconcile-live"] as const;

const RECONCILED = "Coordinator reconciled by recorded operator attestation; original receipt evidence preserved and no task replayed.";

export function dispatchXacpxRecoveryCommand(
  command: string, args: readonly string[], root = path.join(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex"), "run", "xacpx-coordinators")
): number | Promise<number> {
  const live = command === "inspect-live" || command === "reconcile-live";
  const inspect = command === "inspect" || command === "inspect-live";
  if (!inspect && command !== "reconcile" && command !== "reconcile-live")
    throw unsupportedChoice("xacpx recovery command", command, XACPX_RECOVERY_COMMANDS);
  const [session, workspace, digest, evidence] = args;
  if (!session || !workspace || !path.isAbsolute(workspace) ||
      (inspect ? args.length !== 2 : args.length !== 4 || !digest || !evidence?.trim()))
    throw new ConfigError("xacpx recovery requires <coordinator-session> <absolute-workspace>; reconcile also requires <checkpoint-digest> <verified-cleanup-evidence>.");
  if (live) {
    const request = operatorRecoveryRequestSchema.parse(inspect
      ? { action: "inspect", coordinatorSession: session, workspace }
      : { action: "reconcile", coordinatorSession: session, workspace, checkpointDigest: digest, evidence });
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
    const token = readIngressControlSecret(codexHome);
    if (!token) throw new ConfigError("Router ingress control secret is not installed.");
    return requestLiveXacpxRecovery(ingressControlSocketPath(codexHome), token, request).then((result) => {
      if (!result || typeof result !== "object" ||
          !("coordinatorSession" in result) || result.coordinatorSession !== session ||
          (!inspect && (!("reconciled" in result) || result.reconciled !== true))) {
        throw new ConfigError("Invalid live XACPX recovery response; inspect again before retrying.");
      }
      writeLine(inspect ? JSON.stringify(result, null, 2) : RECONCILED);
      return 0;
    });
  }
  if (!hasXacpxCoordinatorJournal(root, session))
    throw new ConfigError("No existing journal for that coordinator.");
  // Offline recovery requires the exclusive lease. Live recovery is handled
  // by its existing owner above; never bypass this lock.
  const journal = openXacpxCoordinatorJournal(root, session, workspace);
  try {
    const snapshot = journal.previous;
    if (!snapshot) throw new ConfigError("No coordinator checkpoint.");
    if (inspect) {
      writeLine(JSON.stringify(inspectCoordinatorCheckpoint(snapshot, journal.inspectTickets(snapshot.recoveryTickets)), null, 2));
      return 0;
    }
    reconcileCoordinatorCheckpoint(journal, snapshot, digest!, evidence!);
    writeLine(RECONCILED);
    return 0;
  } finally {
    journal.close();
  }
}
