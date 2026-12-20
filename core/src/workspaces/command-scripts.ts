/**
The `commands` section of a workspace's `autodev.jsonc`: the repository's own
scripts it offers to AutoDev's `run_script` command, and the operator approval
that activates them.

The repository only *declares* scripts. A declaration grants nothing until the
operator approves that exact entry, field for field; any later difference --
a new script, other arguments, another execution class or a wider host root --
is pending approval and is never exposed. Editing the workspace can therefore
only withdraw a script, never add or widen one.
*/
import { isRecord } from "../shared/object-guards.ts";
import { compareStrings } from "../shared/sorting.ts";
import { hasControlCharacters } from "../shared/text-guards.ts";

export const WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA = "autodev-workspace-command-scripts-approval-v1" as const;

/**
The execution classes a workspace script may declare. `host_install` is the
only class that may write outside the workspace, and only to its approved
home-relative roots.
*/
export const WORKSPACE_SCRIPT_EXECUTION_CLASSES = ["validation", "workspace_mutation", "host_install"] as const;
export type WorkspaceScriptExecutionClass = (typeof WORKSPACE_SCRIPT_EXECUTION_CLASSES)[number];

/**
What the broker runs after a `host_install` script settles successfully.
`service_restart` restarts the Runtime's services, the gateway that served the
call included, which cannot happen while that call is still running.
*/
export const WORKSPACE_SCRIPT_POST_SETTLE_ACTIONS = ["service_restart"] as const;
export type WorkspaceScriptPostSettleAction = (typeof WORKSPACE_SCRIPT_POST_SETTLE_ACTIONS)[number];

/**
The canonical commands a workspace script may implement for scoped calls:
the operations whose scope is a set of files the tool itself accepts.
*/
export const WORKSPACE_SCOPABLE_COMMANDS = ["test", "lint", "lint_fix", "format_check", "format_fix"] as const;
export type WorkspaceScopableCommand = (typeof WORKSPACE_SCOPABLE_COMMANDS)[number];

/**
A script that runs one canonical command on the files a call selects. A
generic profile cannot scope a repository's own checks: it does not know the
tool behind `pnpm test`, and arguments forwarded through a script that chains
several tools reach only the last one (or, behind a literal `--`, none: Vitest
then ignores the filter and runs the whole suite). A script the repository
declares for the purpose names a tool that takes the selected files as
trailing arguments; `testNamePatternOption` is that tool's `--name=` option
for a test-name filter.
*/
export interface WorkspaceScriptScope {
    readonly command: WorkspaceScopableCommand;
    readonly testNamePatternOption: string | null;
}

const TEST_NAME_PATTERN_OPTION_PATTERN = /^--[a-z][a-z0-9-]{0,63}=$/u;

export const MAX_WORKSPACE_SCRIPTS = 16;
export const MAX_WORKSPACE_SCRIPT_TIMEOUT_MS = 900_000;
const MAX_SCRIPT_ARGS = 32;
const MAX_SCRIPT_ARG_LENGTH = 4096;
const MAX_HOST_WRITE_ROOTS = 16;
/**
Manifest script names (`build`, `lint:fix`, `install:autodev`). The first
character is never `-`, so a name can never be read as an option.
*/
const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;
const HOST_ROOT_SEGMENT_PATTERN = /^[A-Za-z0-9._ -]{1,128}$/u;
/**
Installer flags only the operator may pass: approving the command catalogue
is the operator's decision, never a script argument an agent can trigger.
*/
const OPERATOR_ONLY_ARGUMENTS = ["--approve-command-catalogue"] as const;

/**
One script entry, normalized: every optional field has its effective value,
so a declaration and an approval compare field for field.
*/
export interface WorkspaceScriptEntry {
    readonly description: string;
    readonly args: readonly string[];
    readonly executionClass: WorkspaceScriptExecutionClass;
    readonly hostWriteRoots: readonly string[];
    readonly postSettle: WorkspaceScriptPostSettleAction | null;
    readonly timeoutMs: number | null;
    readonly scope: WorkspaceScriptScope | null;
}

export interface WorkspaceCommandsSection {
    readonly scripts: Readonly<Record<string, WorkspaceScriptEntry>>;
}

export interface WorkspaceCommandScriptsApproval {
    readonly schema: typeof WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA;
    readonly workspaceId: string;
    readonly scripts: Readonly<Record<string, WorkspaceScriptEntry>>;
    readonly approvedAt: string;
}

function assertOnlyKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[], name: string): void {
    const unknown = Object.keys(value).find((key) => !keys.includes(key));
    if (unknown !== undefined) throw new TypeError(`${name} contains an unknown field: ${unknown}.`);
}

const CANONICAL_WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;

export function isWorkspaceScriptName(value: unknown): value is string {
    return typeof value === "string" && SCRIPT_NAME_PATTERN.test(value);
}

/**
A home-relative root: plain segments only, never absolute, `~` or `..`.
Exactly `.` names the whole home -- for an installer that writes files
directly in it -- where the host's secret directories stay denied.
*/
export function isHomeRelativeRoot(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
    if (value === ".") return true;
    const segments = value.split("/");
    return segments.every((segment) => segment !== "." && segment !== ".." && HOST_ROOT_SEGMENT_PATTERN.test(segment));
}

function parseFixedArguments(value: unknown, name: string): readonly string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_SCRIPT_ARGS) {
        throw new TypeError(`${name}.args must be an array of at most ${MAX_SCRIPT_ARGS} fixed arguments.`);
    }
    for (const argument of value) {
        if (typeof argument !== "string" || argument.length === 0 || argument.length > MAX_SCRIPT_ARG_LENGTH || hasControlCharacters(argument)) {
            throw new TypeError(`${name}.args must contain only bounded, non-empty strings without control characters.`);
        }
        if (OPERATOR_ONLY_ARGUMENTS.some((flag) => argument === flag || argument.startsWith(`${flag}=`))) {
            const flag = argument.includes("=") ? argument.slice(0, argument.indexOf("=")) : argument;
            throw new TypeError(`${name}.args must not pass ${flag}; only the operator approves the command catalogue.`);
        }
    }
    return value as readonly string[];
}

function parseScriptScope(value: unknown, name: string): WorkspaceScriptScope {
    if (!isRecord(value)) throw new TypeError(`${name}.scope must be an object.`);
    assertOnlyKeys(value, ["command", "testNamePatternOption"], `${name}.scope`);
    const command = value.command;
    if (typeof command !== "string" || !(WORKSPACE_SCOPABLE_COMMANDS as readonly string[]).includes(command)) {
        throw new TypeError(`${name}.scope.command must be one of ${WORKSPACE_SCOPABLE_COMMANDS.join(", ")}.`);
    }
    const option = value.testNamePatternOption;
    if (option !== undefined) {
        if (command !== "test") throw new TypeError(`${name}.scope.testNamePatternOption is valid only for the test command.`);
        if (typeof option !== "string" || !TEST_NAME_PATTERN_OPTION_PATTERN.test(option)) {
            throw new TypeError(`${name}.scope.testNamePatternOption must be a "--name=" option prefix such as "--test-name-pattern=".`);
        }
    }
    return { command: command as WorkspaceScopableCommand, testNamePatternOption: option ?? null };
}

/**
Validate and normalize one declared or approved script entry.
*/
export function parseWorkspaceScriptEntry(value: unknown, name: string): WorkspaceScriptEntry {
    if (!isRecord(value)) throw new TypeError(`${name} must be an object.`);
    assertOnlyKeys(value, ["description", "args", "executionClass", "hostWriteRoots", "postSettle", "timeoutMs", "scope"], name);
    const description = value.description;
    if (typeof description !== "string" || description.trim().length === 0 || description.length > 300 || hasControlCharacters(description)) {
        throw new TypeError(`${name}.description must be a non-empty single-line string of at most 300 characters.`);
    }
    const executionClass = value.executionClass ?? "workspace_mutation";
    if (typeof executionClass !== "string" || !(WORKSPACE_SCRIPT_EXECUTION_CLASSES as readonly string[]).includes(executionClass)) {
        throw new TypeError(`${name}.executionClass must be one of ${WORKSPACE_SCRIPT_EXECUTION_CLASSES.join(", ")}.`);
    }
    const isHostInstall = executionClass === "host_install";
    let hostWriteRoots: readonly string[] = [];
    if (value.hostWriteRoots !== undefined) {
        if (!isHostInstall) throw new TypeError(`${name}.hostWriteRoots is valid only for the host_install class.`);
        if (
            !Array.isArray(value.hostWriteRoots) ||
            value.hostWriteRoots.length === 0 ||
            value.hostWriteRoots.length > MAX_HOST_WRITE_ROOTS ||
            !value.hostWriteRoots.every(isHomeRelativeRoot) ||
            new Set(value.hostWriteRoots).size !== value.hostWriteRoots.length
        ) {
            throw new TypeError(`${name}.hostWriteRoots must list 1-${MAX_HOST_WRITE_ROOTS} unique home-relative directories.`);
        }
        hostWriteRoots = (value.hostWriteRoots as string[]).toSorted(compareStrings);
    } else if (isHostInstall) {
        throw new TypeError(`${name}.hostWriteRoots is required for the host_install class.`);
    }
    let postSettle: WorkspaceScriptPostSettleAction | null = null;
    if (value.postSettle !== undefined) {
        if (!isHostInstall) throw new TypeError(`${name}.postSettle is valid only for the host_install class.`);
        if (typeof value.postSettle !== "string" || !(WORKSPACE_SCRIPT_POST_SETTLE_ACTIONS as readonly string[]).includes(value.postSettle)) {
            throw new TypeError(`${name}.postSettle must be one of ${WORKSPACE_SCRIPT_POST_SETTLE_ACTIONS.join(", ")}.`);
        }
        postSettle = value.postSettle as WorkspaceScriptPostSettleAction;
    }
    let timeoutMs: number | null = null;
    if (value.timeoutMs !== undefined) {
        if (
            !Number.isSafeInteger(value.timeoutMs) ||
            (value.timeoutMs as number) < 1 ||
            (value.timeoutMs as number) > MAX_WORKSPACE_SCRIPT_TIMEOUT_MS
        ) {
            throw new TypeError(`${name}.timeoutMs must be a positive integer of at most ${MAX_WORKSPACE_SCRIPT_TIMEOUT_MS}.`);
        }
        timeoutMs = value.timeoutMs as number;
    }
    let scope: WorkspaceScriptScope | null = null;
    if (value.scope !== undefined) {
        if (isHostInstall) throw new TypeError(`${name}.scope is not valid for the host_install class.`);
        scope = parseScriptScope(value.scope, name);
    }
    return {
        description,
        args: parseFixedArguments(value.args, name),
        executionClass: executionClass as WorkspaceScriptExecutionClass,
        hostWriteRoots,
        postSettle,
        timeoutMs,
        scope
    };
}

/**
The declaration form of a normalized entry (defaults omitted): what
`parseWorkspaceScriptEntry` reads back to the same entry.
*/
export function serializeWorkspaceScriptEntry(entry: WorkspaceScriptEntry): Record<string, unknown> {
    return {
        description: entry.description,
        args: entry.args,
        executionClass: entry.executionClass,
        ...(entry.hostWriteRoots.length > 0 && { hostWriteRoots: entry.hostWriteRoots }),
        ...(entry.postSettle !== null && { postSettle: entry.postSettle }),
        ...(entry.timeoutMs !== null && { timeoutMs: entry.timeoutMs }),
        ...(entry.scope !== null && {
            scope: {
                command: entry.scope.command,
                ...(entry.scope.testNamePatternOption !== null && { testNamePatternOption: entry.scope.testNamePatternOption })
            }
        })
    };
}

export function serializeWorkspaceCommandScriptsApproval(approval: WorkspaceCommandScriptsApproval): Record<string, unknown> {
    return {
        schema: approval.schema,
        workspaceId: approval.workspaceId,
        scripts: Object.fromEntries(Object.entries(approval.scripts).map(([name, entry]) => [name, serializeWorkspaceScriptEntry(entry)])),
        approvedAt: approval.approvedAt
    };
}

function parseScripts(value: unknown, name: string): Readonly<Record<string, WorkspaceScriptEntry>> {
    if (!isRecord(value)) throw new TypeError(`${name} must be an object keyed by script name.`);
    const names = Object.keys(value);
    if (names.length > MAX_WORKSPACE_SCRIPTS) throw new TypeError(`${name} may declare at most ${MAX_WORKSPACE_SCRIPTS} scripts.`);
    const scripts: Record<string, WorkspaceScriptEntry> = {};
    for (const scriptName of names) {
        if (!isWorkspaceScriptName(scriptName)) throw new TypeError(`${name} key "${scriptName}" is not a valid manifest script name.`);
        scripts[scriptName] = parseWorkspaceScriptEntry(value[scriptName], `${name}.${scriptName}`);
    }
    const scoped = Object.values(scripts).flatMap((entry) => (entry.scope ? [entry.scope.command] : []));
    const repeated = scoped.find((command, index) => scoped.indexOf(command) !== index);
    if (repeated !== undefined) throw new TypeError(`${name} may declare at most one script scoping ${repeated}.`);
    return scripts;
}

/**
Validate and normalize the `commands` section of `autodev.jsonc`.
*/
export function parseWorkspaceCommandsSection(value: unknown): WorkspaceCommandsSection {
    if (!isRecord(value)) throw new TypeError("commands must be an object.");
    assertOnlyKeys(value, ["scripts"], "commands");
    return { scripts: value.scripts === undefined ? {} : parseScripts(value.scripts, "commands.scripts") };
}

export function parseWorkspaceCommandScriptsApproval(value: unknown): WorkspaceCommandScriptsApproval {
    if (!isRecord(value)) throw new TypeError("Command scripts approval must be an object.");
    assertOnlyKeys(value, ["schema", "workspaceId", "scripts", "approvedAt"], "Command scripts approval");
    if (value.schema !== WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA) throw new TypeError("Command scripts approval has an unsupported schema.");
    if (typeof value.workspaceId !== "string" || !CANONICAL_WORKSPACE_ID_PATTERN.test(value.workspaceId)) {
        throw new TypeError("Command scripts approval must name a canonical owner/repository workspace.");
    }
    if (typeof value.approvedAt !== "string" || Number.isNaN(Date.parse(value.approvedAt))) {
        throw new TypeError("Command scripts approval must record when it was approved.");
    }
    return {
        schema: WORKSPACE_COMMAND_SCRIPTS_APPROVAL_SCHEMA,
        workspaceId: value.workspaceId,
        scripts: parseScripts(value.scripts, "Command scripts approval scripts"),
        approvedAt: value.approvedAt
    };
}

export function areWorkspaceScriptEntriesEqual(left: WorkspaceScriptEntry, right: WorkspaceScriptEntry): boolean {
    return (
        left.description === right.description &&
        left.executionClass === right.executionClass &&
        left.postSettle === right.postSettle &&
        left.timeoutMs === right.timeoutMs &&
        left.scope?.command === right.scope?.command &&
        left.scope?.testNamePatternOption === right.scope?.testNamePatternOption &&
        left.args.length === right.args.length &&
        left.args.every((argument, index) => argument === right.args[index]) &&
        left.hostWriteRoots.length === right.hostWriteRoots.length &&
        left.hostWriteRoots.every((root, index) => root === right.hostWriteRoots[index])
    );
}

export type WorkspaceScriptState = "approved" | "pending_approval";

export interface WorkspaceScriptStatus {
    readonly name: string;
    readonly state: WorkspaceScriptState;
    readonly declared: WorkspaceScriptEntry;
    readonly approved: WorkspaceScriptEntry | null;
}

/**
Each declared script with whether its exact entry is approved. Approved
entries the workspace no longer declares are not listed: they are inert.
*/
export function workspaceScriptStatuses(
    declared: WorkspaceCommandsSection | null,
    approval: WorkspaceCommandScriptsApproval | null
): readonly WorkspaceScriptStatus[] {
    if (!declared) return [];
    return Object.entries(declared.scripts).map(([name, entry]) => {
        const approved = approval?.scripts[name] ?? null;
        return {
            name,
            state: approved !== null && areWorkspaceScriptEntriesEqual(entry, approved) ? "approved" : "pending_approval",
            declared: entry,
            approved
        };
    });
}

/**
The scripts `run_script` may expose: declared and approved exactly.
*/
export function approvedWorkspaceScripts(
    declared: WorkspaceCommandsSection | null,
    approval: WorkspaceCommandScriptsApproval | null
): Readonly<Record<string, WorkspaceScriptEntry>> {
    return Object.fromEntries(
        workspaceScriptStatuses(declared, approval)
            .filter((status) => status.state === "approved")
            .map((status) => [status.name, status.declared])
    );
}
