import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import {
  checkGatewayTaskListing,
  checkGatewayTools,
  checkGatewayXacpx,
  type GatewayTaskListingReport,
  type GatewayToolListingReport,
  type GatewayXacpxReport
} from "@simulatorlife/autodev-runtime/platform";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import {
  admitExternalWorkspace,
  type ExternalWorkspaceBindingView,
  type PendingExternalWorkspaceRequest,
  readExternalWorkspaceState,
  revokeExternalWorkspace,
  toBindingView
} from "../mcp/external-workspace-admission.ts";
import { isChoice, unsupportedChoice } from "./command-choice.ts";

export const GATEWAY_COMMANDS = [
  "check-tasks",
  "check-tools",
  "check-xacpx",
  "external"
] as const;

/**
The external family's own subcommands.

`external` is a family of its own inside the gateway family: it is a value of
`gateway`, and each of these is a value of `external`. The list is exported so
the help and the tests read the same vocabulary the dispatcher validates
against, rather than a second spelling of it.
*/
export const EXTERNAL_SUBCOMMANDS = ["list", "admit", "revoke"] as const;

/**
The external family's subcommands, each with the arguments it takes.

The help prints these, so a subcommand is documented where it is dispatched
from rather than in a second list that could fall behind it.
*/
export const EXTERNAL_SUBCOMMAND_USAGE: Readonly<
  Record<(typeof EXTERNAL_SUBCOMMANDS)[number], string>
> = {
  list: "external list",
  admit:
    "external admit --conversation <digest> --role <role> --workspace <absolute-path> [--rebind]",
  revoke: "external revoke --conversation <digest> --role <role>"
};

export interface GatewayCommandBackend {
  checkTasks(): Promise<readonly GatewayTaskListingReport[]>;
  checkTools(): Promise<readonly GatewayToolListingReport[]>;
  checkXacpx(): Promise<readonly GatewayXacpxReport[]>;
  externalList?(): {
    readonly revision: string;
    readonly bindings: readonly ExternalWorkspaceBindingView[];
    readonly pending: readonly PendingExternalWorkspaceRequest[];
  };
  externalAdmit?(options: {
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly rebind: boolean;
  }): {
    readonly revision: string;
    readonly binding: ExternalWorkspaceBindingView;
    readonly rebound: boolean;
  };
  externalRevoke?(options: {
    readonly conversationKey: string;
    readonly role: string;
  }): {
    readonly revision: string;
    readonly revoked: boolean;
  };
}

function runtimeHome(): string {
  const home = process.env.HOME?.trim() || homedir();
  return process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
}

const defaultGatewayBackend: GatewayCommandBackend = {
  checkTasks: () => checkGatewayTaskListing(runtimeHome()),
  checkTools: () => checkGatewayTools(runtimeHome()),
  checkXacpx: () =>
    checkGatewayXacpx(runtimeHome(), process.env.HOME?.trim() || homedir()),
  externalList: () => {
    const state = readExternalWorkspaceState(runtimeHome());
    return {
      revision: state.revision,
      bindings: state.bindings.map(toBindingView),
      pending: state.pending
    };
  },
  externalAdmit: (options) =>
    admitExternalWorkspace({
      codexHome: runtimeHome(),
      conversationKey: options.conversationKey,
      role: options.role,
      workspace: options.workspace,
      admittedBy: "cli",
      rebind: options.rebind
    }),
  externalRevoke: (options) =>
    revokeExternalWorkspace({
      codexHome: runtimeHome(),
      conversationKey: options.conversationKey,
      role: options.role
    })
};

function parseExternalFlags(arguments_: readonly string[]): {
  conversation?: string;
  role?: string;
  workspace?: string;
  rebind: boolean;
} {
  const parsed: {
    conversation?: string;
    role?: string;
    workspace?: string;
    rebind: boolean;
  } = { rebind: false };
  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index];
    if (token === "--rebind") {
      parsed.rebind = true;
      continue;
    }
    const next = arguments_[index + 1];
    if (token === "--conversation" && next !== undefined) {
      parsed.conversation = next;
      index += 1;
      continue;
    }
    if (token === "--role" && next !== undefined) {
      parsed.role = next;
      index += 1;
      continue;
    }
    if (token === "--workspace" && next !== undefined) {
      parsed.workspace = next;
      index += 1;
      continue;
    }
    throw new ConfigError(
      `Unsupported or incomplete flag for gateway external: ${token ?? ""}`
    );
  }
  return parsed;
}

function dispatchExternalCommand(
  arguments_: readonly string[],
  backend: GatewayCommandBackend
): number {
  const [subcommand, ...rest] = arguments_;
  if (!subcommand || !isChoice(subcommand, EXTERNAL_SUBCOMMANDS)) {
    throw unsupportedChoice(
      "gateway external subcommand",
      subcommand ?? "",
      EXTERNAL_SUBCOMMANDS
    );
  }
  if (subcommand === "list") {
    if (rest.length > 0) {
      throw new ConfigError("gateway external list does not accept arguments");
    }
    const result = (
      backend.externalList ?? defaultGatewayBackend.externalList!
    )();
    writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
    return 0;
  }
  const flags = parseExternalFlags(rest);
  if (!flags.conversation || !flags.role) {
    throw new ConfigError(
      `gateway external ${subcommand} requires --conversation <digest> and --role <role>`
    );
  }
  if (subcommand === "admit") {
    if (!flags.workspace) {
      throw new ConfigError(
        "gateway external admit requires --workspace <absolute-path>"
      );
    }
    const result = (
      backend.externalAdmit ?? defaultGatewayBackend.externalAdmit!
    )({
      conversationKey: flags.conversation,
      role: flags.role,
      workspace: flags.workspace,
      rebind: flags.rebind
    });
    writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
    return 0;
  }
  if (flags.workspace || flags.rebind) {
    throw new ConfigError(
      "gateway external revoke only accepts --conversation and --role"
    );
  }
  const result = (
    backend.externalRevoke ?? defaultGatewayBackend.externalRevoke!
  )({
    conversationKey: flags.conversation,
    role: flags.role
  });
  writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
  return 0;
}

export function dispatchGatewayCommand(
  command: string,
  arguments_: readonly string[],
  backend: GatewayCommandBackend = defaultGatewayBackend
): Promise<number> {
  if (!isChoice(command, GATEWAY_COMMANDS))
    throw unsupportedChoice("gateway command", command, GATEWAY_COMMANDS);
  if (command === "external") {
    return Promise.resolve(dispatchExternalCommand(arguments_, backend));
  }
  if (arguments_.length > 0)
    throw new ConfigError(
      "gateway commands do not accept positional arguments"
    );
  return printGatewayReport(
    command === "check-tasks"
      ? backend.checkTasks()
      : command === "check-tools"
        ? backend.checkTools()
        : backend.checkXacpx()
  );
}

async function printGatewayReport(
  report: Promise<
    readonly (
      GatewayTaskListingReport | GatewayToolListingReport | GatewayXacpxReport
    )[]
  >
): Promise<number> {
  const roles = await report;
  const ok = roles.length > 0 && roles.every((role) => role.status === "ok");
  writeLine(JSON.stringify({ ok, roles }, null, 2));
  return ok ? 0 : 1;
}
