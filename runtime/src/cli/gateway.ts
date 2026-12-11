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

import { enrollChatgptConversation } from "../mcp/chatgpt-browser-continuation.ts";
import { type BrowserTabEnrollmentView, createBrowserEnrollmentStore, toBrowserTabEnrollmentView } from "../mcp/chatgpt-browser-enrollments.ts";
import { createOpenCliChatgptTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { isChoice, unsupportedChoice } from "./command-choice.ts";

export const GATEWAY_COMMANDS = ["check-tasks", "check-tools", "check-xacpx", "goal-tabs"] as const;

export const GOAL_TABS_SUBCOMMANDS = ["list", "enroll", "revoke"] as const;

export const GOAL_TABS_SUBCOMMAND_USAGE: Readonly<Record<(typeof GOAL_TABS_SUBCOMMANDS)[number], string>> = {
    list: "goal-tabs list",
    enroll: "goal-tabs enroll --conversation <uuid-or-url>   (explicit operator diagnostics/recovery)",
    revoke: "goal-tabs revoke --enrollment <uuid> [--reason <text>]"
};

export interface GatewayCommandBackend {
    checkTasks(): Promise<readonly GatewayTaskListingReport[]>;
    checkTools(): Promise<readonly GatewayToolListingReport[]>;
    checkXacpx(): Promise<readonly GatewayXacpxReport[]>;
    goalTabsList?(): readonly BrowserTabEnrollmentView[];
    goalTabsEnroll?(conversationId: string): Promise<{ readonly enrollment: BrowserTabEnrollmentView; readonly submitted: boolean }>;
    goalTabsRevoke?(enrollmentId: string, reason: string): BrowserTabEnrollmentView | null;
}

function runtimeHome(): string {
    const home = process.env.HOME?.trim() || homedir();
    return process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
}

function openBrowserTabs() {
    const codexHome = runtimeHome();
    return createBrowserEnrollmentStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
}

const defaultGatewayBackend: GatewayCommandBackend = {
    checkTasks: () => checkGatewayTaskListing(runtimeHome()),
    checkTools: () => checkGatewayTools(runtimeHome()),
    checkXacpx: () => checkGatewayXacpx(runtimeHome(), process.env.HOME?.trim() || homedir()),
    goalTabsList: () => openBrowserTabs().listViews(),
    goalTabsEnroll: async (conversationId) => {
        const enrollments = openBrowserTabs();
        const driver = createOpenCliChatgptTabDriver();
        const { enrollment, submitted } = await enrollChatgptConversation({ enrollments, driver, conversationId });
        return { enrollment: toBrowserTabEnrollmentView(enrollment), submitted };
    },
    goalTabsRevoke: (enrollmentId, reason) => {
        const enrollments = openBrowserTabs();
        const pending = enrollments.revokePendingIdentity(enrollmentId, reason);
        if (pending) return pending;
        const revoked = enrollments.revoke(enrollmentId, reason);
        if (revoked?.pageId) {
            void createOpenCliChatgptTabDriver()
                .unbind({ ...revoked, pageId: revoked.pageId })
                .catch(() => {});
        }
        return revoked && toBrowserTabEnrollmentView(revoked);
    }
};

async function dispatchGoalTabsCommand(arguments_: readonly string[], backend: GatewayCommandBackend): Promise<number> {
    const [subcommand, ...rest] = arguments_;
    if (!subcommand || !isChoice(subcommand, GOAL_TABS_SUBCOMMANDS)) {
        throw unsupportedChoice("gateway goal-tabs subcommand", subcommand ?? "", GOAL_TABS_SUBCOMMANDS);
    }
    if (subcommand === "list") {
        if (rest.length > 0) throw new ConfigError("gateway goal-tabs list does not accept arguments");
        const tabs = (backend.goalTabsList ?? defaultGatewayBackend.goalTabsList!)();
        writeLine(JSON.stringify({ ok: true, tabs }, null, 2));
        return 0;
    }
    if (subcommand === "enroll") {
        if (rest.length !== 2 || rest[0] !== "--conversation" || !rest[1]) {
            throw new ConfigError("gateway goal-tabs enroll requires --conversation <uuid-or-url>");
        }
        const result = await (backend.goalTabsEnroll ?? defaultGatewayBackend.goalTabsEnroll!)(rest[1]);
        writeLine(
            JSON.stringify(
                {
                    ok: result.submitted,
                    ...result,
                    next: result.submitted
                        ? "The challenge was submitted in the explicitly selected conversation; enrollment is verified when it calls workspace__get_goal (see goal-tabs list)."
                        : "Submission was not confirmed. Inspect goal-tabs list before attempting any recovery; an uncertain challenge is never replayed."
                },
                null,
                2
            )
        );
        return result.submitted ? 0 : 1;
    }
    let enrollmentId: string | undefined;
    let reason = "Revoked by operator.";
    for (let index = 0; index < rest.length; index += 2) {
        const [flag, value] = [rest[index], rest[index + 1]];
        if (value === undefined) throw new ConfigError(`Missing value for ${flag ?? ""}`);
        if (flag === "--enrollment") enrollmentId = value;
        else if (flag === "--reason") reason = value;
        else throw new ConfigError(`Unsupported flag for gateway goal-tabs revoke: ${flag ?? ""}`);
    }
    if (!enrollmentId) throw new ConfigError("gateway goal-tabs revoke requires --enrollment <uuid>");
    const revoked = (backend.goalTabsRevoke ?? defaultGatewayBackend.goalTabsRevoke!)(enrollmentId, reason);
    writeLine(JSON.stringify({ ok: revoked !== null, tab: revoked }, null, 2));
    return revoked ? 0 : 1;
}

export function dispatchGatewayCommand(
    command: string,
    arguments_: readonly string[],
    backend: GatewayCommandBackend = defaultGatewayBackend
): Promise<number> {
    if (!isChoice(command, GATEWAY_COMMANDS)) throw unsupportedChoice("gateway command", command, GATEWAY_COMMANDS);
    if (command === "goal-tabs") {
        return dispatchGoalTabsCommand(arguments_, backend);
    }
    if (arguments_.length > 0) throw new ConfigError("gateway commands do not accept positional arguments");
    return printGatewayReport(
        command === "check-tasks" ? backend.checkTasks() : command === "check-tools" ? backend.checkTools() : backend.checkXacpx()
    );
}

async function printGatewayReport(
    report: Promise<readonly (GatewayTaskListingReport | GatewayToolListingReport | GatewayXacpxReport)[]>
): Promise<number> {
    const roles = await report;
    const ok = roles.length > 0 && roles.every((role) => role.status === "ok");
    writeLine(JSON.stringify({ ok, roles }, null, 2));
    return ok ? 0 : 1;
}
