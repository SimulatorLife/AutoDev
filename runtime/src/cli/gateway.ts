import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import {
  checkGatewayTaskListing,
  checkGatewayTools,
  type GatewayTaskListingReport,
  type GatewayToolListingReport
} from "@simulatorlife/autodev-runtime/platform";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { isChoice, unsupportedChoice } from "./command-choice.ts";

export const GATEWAY_COMMANDS = ["check-tasks", "check-tools"] as const;

export interface GatewayCommandBackend {
  checkTasks(): Promise<readonly GatewayTaskListingReport[]>;
  checkTools(): Promise<readonly GatewayToolListingReport[]>;
}

function runtimeHome(): string {
  const home = process.env.HOME?.trim() || homedir();
  return process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
}

const defaultGatewayBackend: GatewayCommandBackend = {
  checkTasks: () => checkGatewayTaskListing(runtimeHome()),
  checkTools: () => checkGatewayTools(runtimeHome())
};

export function dispatchGatewayCommand(
  command: string,
  arguments_: readonly string[],
  backend: GatewayCommandBackend = defaultGatewayBackend
): Promise<number> {
  if (!isChoice(command, GATEWAY_COMMANDS))
    throw unsupportedChoice("gateway command", command, GATEWAY_COMMANDS);
  if (arguments_.length > 0)
    throw new ConfigError("gateway commands do not accept positional arguments");
  return printGatewayReport(
    command === "check-tasks" ? backend.checkTasks() : backend.checkTools()
  );
}

async function printGatewayReport(
  report: Promise<readonly (GatewayTaskListingReport | GatewayToolListingReport)[]>
): Promise<number> {
  const roles = await report;
  const ok = roles.length > 0 && roles.every((role) => role.status === "ok");
  writeLine(JSON.stringify({ ok, roles }, null, 2));
  return ok ? 0 : 1;
}
