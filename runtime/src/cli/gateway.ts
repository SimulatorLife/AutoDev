import { homedir } from "node:os";
import path from "node:path";

import type { ChatgptGoalProbeEvidence } from "@simulatorlife/autodev-core";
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
import {
    createChatgptConversationAliasStore,
    diagnosticsVerificationPrompt,
    type VerifiedChatgptConversationAlias,
    verifyChatgptConversation
} from "../mcp/chatgpt-conversation-aliases.ts";
import {
    applyGatewayOperatorGoalAction,
    type GatewayOperatorGoal,
    listGatewayOperatorGoalProbes,
    listGatewayOperatorGoals
} from "../mcp/chatgpt-goal-operator.ts";
import { type ChatgptGoalOperatorAction, type ChatgptGoalOperatorClearReceipt, createChatgptGoalStore } from "../mcp/chatgpt-goals.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../mcp/external-workspace-admission.ts";
import {
    type ExternalWorkspaceBindingView,
    type PendingExternalWorkspaceRequest,
    readExternalWorkspaceState,
    toBindingView
} from "../mcp/external-workspace-state.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { isChoice, unsupportedChoice } from "./command-choice.ts";

export const GATEWAY_COMMANDS = ["check-tasks", "check-tools", "check-xacpx", "conversations", "external", "goals", "goal-tabs"] as const;

export const CONVERSATIONS_SUBCOMMANDS = ["list", "verify"] as const;

export const CONVERSATIONS_SUBCOMMAND_USAGE: Readonly<Record<(typeof CONVERSATIONS_SUBCOMMANDS)[number], string>> = {
    list: "conversations list",
    verify: "conversations verify --conversation <uuid> [--submit true]   (read-only diagnostics identity; does not enable /goal continuation)"
};

export const GOAL_TABS_SUBCOMMANDS = ["list", "enroll", "revoke"] as const;

export const GOAL_TABS_SUBCOMMAND_USAGE: Readonly<Record<(typeof GOAL_TABS_SUBCOMMANDS)[number], string>> = {
    list: "goal-tabs list",
    enroll: "goal-tabs enroll --conversation <uuid-or-url>   (explicit operator diagnostics/recovery)",
    revoke: "goal-tabs revoke --enrollment <uuid> [--reason <text>]"
};

export const GOALS_SUBCOMMANDS = ["list", "probes", "pause", "resume", "cancel", "clear", "last-clear", "reconcile"] as const;

export const GOALS_SUBCOMMAND_USAGE: Readonly<Record<(typeof GOALS_SUBCOMMANDS)[number], string>> = {
    list: "goals list",
    probes: "goals probes",
    pause: "goals pause --record <64-hex> --revision <n> [--reason <text>]",
    resume: "goals resume --record <64-hex> --revision <n>",
    cancel: "goals cancel --record <64-hex> --revision <n> [--reason <text>]",
    clear: "goals clear --record <64-hex> --revision <n> --reason <settlement-note>",
    "last-clear": "goals last-clear --record <64-hex>",
    reconcile: "goals reconcile --record <64-hex> --revision <n> --dispatch <uuid> --outcome <acknowledged|cancelled> [--reason <text>]"
};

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
export const EXTERNAL_SUBCOMMAND_USAGE: Readonly<Record<(typeof EXTERNAL_SUBCOMMANDS)[number], string>> = {
    list: "external list",
    admit: "external admit --conversation <digest> --role <role> --workspace <absolute-path> [--rebind]",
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
    externalAdmit?(options: { readonly conversationKey: string; readonly role: string; readonly workspace: string; readonly rebind: boolean }): {
        readonly revision: string;
        readonly binding: ExternalWorkspaceBindingView;
        readonly rebound: boolean;
    };
    externalRevoke?(options: { readonly conversationKey: string; readonly role: string }): {
        readonly revision: string;
        readonly revoked: boolean;
    };
    goalsList?(): readonly GatewayOperatorGoal[];
    goalProbes?(): readonly ChatgptGoalProbeEvidence[];
    goalLastClear?(recordKey: string): ChatgptGoalOperatorClearReceipt | null;
    goalTabsList?(): readonly BrowserTabEnrollmentView[];
    goalTabsEnroll?(conversationId: string): Promise<{ readonly enrollment: BrowserTabEnrollmentView; readonly submitted: boolean }>;
    goalTabsRevoke?(enrollmentId: string, reason: string): BrowserTabEnrollmentView | null;
    conversationsList?(): readonly (VerifiedChatgptConversationAlias & { readonly sessionId: string | null })[];
    conversationsVerify?(options: { readonly conversationId: string; readonly submit?: boolean }): Promise<
        | {
              readonly mode: "manual";
              readonly verificationId: string;
              readonly browserConversationId: string;
              readonly challenge: string;
              readonly expiresAt: string;
              readonly prompt: string;
          }
        | {
              readonly mode: "explicit_tab";
              readonly verificationId: string;
              readonly browserConversationId: string;
              readonly expiresAt: string;
              readonly submitted: boolean;
          }
    >;
    goalsAction?(action: ChatgptGoalOperatorAction): {
        readonly recordKey: string;
        readonly revision: number;
        readonly status: string;
    };
}

function runtimeHome(): string {
    const home = process.env.HOME?.trim() || homedir();
    return process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
}

function openBrowserTabs() {
    const codexHome = runtimeHome();
    return createBrowserEnrollmentStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
}

function openGoalStore() {
    const codexHome = runtimeHome();
    return createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
}

const defaultGatewayBackend: GatewayCommandBackend = {
    checkTasks: () => checkGatewayTaskListing(runtimeHome()),
    checkTools: () => checkGatewayTools(runtimeHome()),
    checkXacpx: () => checkGatewayXacpx(runtimeHome(), process.env.HOME?.trim() || homedir()),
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
        }),
    goalsList: () => listGatewayOperatorGoals(runtimeHome()),
    goalProbes: () => listGatewayOperatorGoalProbes(runtimeHome()),
    goalLastClear: (recordKey) => openGoalStore().getLastOperatorClear(recordKey),
    goalsAction: (action) => applyGatewayOperatorGoalAction(runtimeHome(), action),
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
    },
    conversationsList: () =>
        createChatgptConversationAliasStore(mcpGatewayDirectory(runtimeHome()))
            .list()
            .map((entry) => ({
                ...entry,
                sessionId: nativeSessionIdentity({ client: "chatgpt", sessionId: entry.conversationKey })
            })),
    conversationsVerify: async ({ conversationId, submit }) => {
        const aliases = createChatgptConversationAliasStore(mcpGatewayDirectory(runtimeHome()));
        if (!submit) {
            const verification = aliases.beginVerification(conversationId);
            return {
                mode: "manual" as const,
                ...verification,
                prompt: diagnosticsVerificationPrompt(verification.challenge)
            };
        }
        const driver = createOpenCliChatgptTabDriver();
        const result = await verifyChatgptConversation({ aliases, driver, expectedUuid: conversationId });
        return {
            mode: "explicit_tab" as const,
            ...result
        };
    }
};

async function dispatchConversationsCommand(arguments_: readonly string[], backend: GatewayCommandBackend): Promise<number> {
    const [subcommand, ...rest] = arguments_;
    if (!subcommand || !isChoice(subcommand, CONVERSATIONS_SUBCOMMANDS)) {
        throw unsupportedChoice("gateway conversations subcommand", subcommand ?? "", CONVERSATIONS_SUBCOMMANDS);
    }
    if (subcommand === "list") {
        if (rest.length > 0) throw new ConfigError("gateway conversations list does not accept arguments");
        const conversations = (backend.conversationsList ?? defaultGatewayBackend.conversationsList!)();
        writeLine(JSON.stringify({ ok: true, conversations }, null, 2));
        return 0;
    }
    let conversationId: string | undefined;
    let shouldSubmit = false;
    for (let index = 0; index < rest.length; index += 2) {
        const [flag, value] = [rest[index], rest[index + 1]];
        if (flag === "--conversation" && value && !conversationId) conversationId = value;
        else if (flag === "--submit" && value === "true" && !shouldSubmit) shouldSubmit = true;
        else throw new ConfigError(`Unsupported or incomplete flag for gateway conversations verify: ${flag ?? ""}`);
    }
    if (!conversationId) throw new ConfigError("gateway conversations verify requires --conversation <uuid>");
    const result = await (backend.conversationsVerify ?? defaultGatewayBackend.conversationsVerify!)({ conversationId, submit: shouldSubmit });
    if (result.mode === "manual") {
        writeLine(
            JSON.stringify(
                {
                    ok: true,
                    ...result,
                    next: "Send the prompt above once in that ChatGPT conversation to verify its read-only diagnostics identity (does not enroll the tab for /goal continuation)."
                },
                null,
                2
            )
        );
        return 0;
    }
    writeLine(
        JSON.stringify(
            {
                ok: result.submitted,
                ...result,
                next: result.submitted
                    ? "The read-only verification challenge was submitted and the browser tab was immediately unbound; the alias is recorded once ChatGPT confirms it via workspace__get_goal."
                    : "The verification prompt could not be submitted; the browser tab was unbound."
            },
            null,
            2
        )
    );
    return result.submitted ? 0 : 1;
}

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
        throw new ConfigError(`Unsupported or incomplete flag for gateway external: ${token ?? ""}`);
    }
    return parsed;
}

function dispatchExternalCommand(arguments_: readonly string[], backend: GatewayCommandBackend): number {
    const [subcommand, ...rest] = arguments_;
    if (!subcommand || !isChoice(subcommand, EXTERNAL_SUBCOMMANDS)) {
        throw unsupportedChoice("gateway external subcommand", subcommand ?? "", EXTERNAL_SUBCOMMANDS);
    }
    if (subcommand === "list") {
        if (rest.length > 0) {
            throw new ConfigError("gateway external list does not accept arguments");
        }
        const result = (backend.externalList ?? defaultGatewayBackend.externalList!)();
        writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
        return 0;
    }
    const flags = parseExternalFlags(rest);
    if (!flags.conversation || !flags.role) {
        throw new ConfigError(`gateway external ${subcommand} requires --conversation <digest> and --role <role>`);
    }
    if (subcommand === "admit") {
        if (!flags.workspace) {
            throw new ConfigError("gateway external admit requires --workspace <absolute-path>");
        }
        const result = (backend.externalAdmit ?? defaultGatewayBackend.externalAdmit!)({
            conversationKey: flags.conversation,
            role: flags.role,
            workspace: flags.workspace,
            rebind: flags.rebind
        });
        writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
        return 0;
    }
    if (flags.workspace || flags.rebind) {
        throw new ConfigError("gateway external revoke only accepts --conversation and --role");
    }
    const result = (backend.externalRevoke ?? defaultGatewayBackend.externalRevoke!)({
        conversationKey: flags.conversation,
        role: flags.role
    });
    writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
    return 0;
}

function parseGoalFlags(arguments_: readonly string[]): {
    record?: string;
    revision?: number;
    dispatch?: string;
    outcome?: string;
    reason?: string;
} {
    const parsed: {
        record?: string;
        revision?: number;
        dispatch?: string;
        outcome?: string;
        reason?: string;
    } = {};
    for (let index = 0; index < arguments_.length; index += 1) {
        const token = arguments_[index];
        const next = arguments_[index + 1];
        if (token === "--record" && next !== undefined) {
            parsed.record = next;
            index += 1;
            continue;
        }
        if (token === "--revision" && next !== undefined) {
            const value = Number(next);
            if (!Number.isSafeInteger(value) || value < 0) {
                throw new ConfigError(`Invalid --revision value: ${next}`);
            }
            parsed.revision = value;
            index += 1;
            continue;
        }
        if (token === "--dispatch" && next !== undefined) {
            parsed.dispatch = next;
            index += 1;
            continue;
        }
        if (token === "--outcome" && next !== undefined) {
            parsed.outcome = next;
            index += 1;
            continue;
        }
        if (token === "--reason" && next !== undefined) {
            parsed.reason = next;
            index += 1;
            continue;
        }
        throw new ConfigError(`Unsupported or incomplete flag for gateway goals: ${token ?? ""}`);
    }
    return parsed;
}

function dispatchGoalsCommand(arguments_: readonly string[], backend: GatewayCommandBackend): number {
    const [subcommand, ...rest] = arguments_;
    if (!subcommand || !isChoice(subcommand, GOALS_SUBCOMMANDS)) {
        throw unsupportedChoice("gateway goals subcommand", subcommand ?? "", GOALS_SUBCOMMANDS);
    }
    if (subcommand === "list") {
        if (rest.length > 0) {
            throw new ConfigError("gateway goals list does not accept arguments");
        }
        const goals = (backend.goalsList ?? defaultGatewayBackend.goalsList!)();
        writeLine(JSON.stringify({ ok: true, goals }, null, 2));
        return 0;
    }
    if (subcommand === "probes") {
        if (rest.length > 0) {
            throw new ConfigError("gateway goals probes does not accept arguments");
        }
        const probes = (backend.goalProbes ?? defaultGatewayBackend.goalProbes!)();
        writeLine(JSON.stringify({ ok: true, probes }, null, 2));
        return 0;
    }
    const flags = parseGoalFlags(rest);
    if (subcommand === "last-clear") {
        if (!flags.record || rest.length !== 2) {
            throw new ConfigError("gateway goals last-clear requires only --record <64-hex>");
        }
        const receipt = (backend.goalLastClear ?? defaultGatewayBackend.goalLastClear!)(flags.record);
        writeLine(JSON.stringify({ ok: true, receipt }, null, 2));
        return 0;
    }
    if (!flags.record || flags.revision === undefined) {
        throw new ConfigError(`gateway goals ${subcommand} requires --record <64-hex> and --revision <n>`);
    }
    const apply = backend.goalsAction ?? defaultGatewayBackend.goalsAction!;
    if (subcommand === "reconcile") {
        if (!flags.dispatch || (flags.outcome !== "acknowledged" && flags.outcome !== "cancelled")) {
            throw new ConfigError("gateway goals reconcile requires --dispatch <uuid> and --outcome <acknowledged|cancelled>");
        }
        const result = apply({
            action: "reconcile_ambiguous",
            recordKey: flags.record,
            expectedRevision: flags.revision,
            dispatchId: flags.dispatch,
            outcome: flags.outcome,
            ...(flags.reason && { reason: flags.reason })
        });
        writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
        return 0;
    }
    if (flags.dispatch || flags.outcome) {
        throw new ConfigError(`gateway goals ${subcommand} does not accept --dispatch or --outcome`);
    }
    if (subcommand === "clear" && !flags.reason?.trim()) {
        throw new ConfigError("gateway goals clear requires a settlement note via --reason");
    }
    const result = apply({
        action: subcommand,
        recordKey: flags.record,
        expectedRevision: flags.revision,
        ...(flags.reason && { reason: flags.reason })
    });
    writeLine(JSON.stringify({ ok: true, ...result }, null, 2));
    return 0;
}

export function dispatchGatewayCommand(
    command: string,
    arguments_: readonly string[],
    backend: GatewayCommandBackend = defaultGatewayBackend
): Promise<number> {
    if (!isChoice(command, GATEWAY_COMMANDS)) throw unsupportedChoice("gateway command", command, GATEWAY_COMMANDS);
    if (command === "conversations") {
        return dispatchConversationsCommand(arguments_, backend);
    }
    if (command === "external") {
        return Promise.resolve(dispatchExternalCommand(arguments_, backend));
    }
    if (command === "goals") {
        return Promise.resolve(dispatchGoalsCommand(arguments_, backend));
    }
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
