/**
The `commands` section of a workspace's `autodev.jsonc`: the repository's own
scripts AutoDev's `run_script` command may run. Declaring a script is what
makes it available; the entry's execution class and host roots bound what it
may write.
*/
import { isRecord } from "../shared/object-guards.ts";
import { compareStrings } from "../shared/sorting.ts";
import { hasControlCharacters } from "../shared/text-guards.ts";

/**
The execution classes a workspace script may declare. `host_install` is the
only class that may write outside the workspace, and only to its declared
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
    readonly workers: WorkspaceScriptWorkers | null;
}

/**
How many worker processes one run of the command starts: the tool's `--name=`
option, and the count a call that names none runs with. Without it a test
runner sizes itself to the whole machine, whatever else is running there.
*/
export interface WorkspaceScriptWorkers {
    readonly option: string;
    readonly default: number;
}

export const MAX_WORKSPACE_SCRIPT_WORKERS = 64;

const SCOPE_OPTION_PATTERN = /^--[a-z][a-z0-9-]{0,63}=$/u;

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
One script entry, normalized: every optional field has its effective value.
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
    /**
    Paths outside canonical validation inputs, denied to both the command and
    its input observer. Separate nested checkouts are a typical example.
    */
    readonly isolatedValidationPaths: readonly string[];
}

function assertOnlyKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[], name: string): void {
    const unknown = Object.keys(value).find((key) => !keys.includes(key));
    if (unknown !== undefined) throw new TypeError(`${name} contains an unknown field: ${unknown}.`);
}

function isWorkspaceScriptName(value: unknown): value is string {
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

/**
A literal workspace path for a command input boundary. No globs, paths outside
that workspace, special components or shell characters are accepted.
*/
const COMMAND_INPUT_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;

export function isCommandInputRelativePath(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
    return value.split("/").every((segment) => segment !== "." && segment !== ".." && COMMAND_INPUT_SEGMENT_PATTERN.test(segment));
}

function parseIsolatedValidationPaths(value: unknown): readonly string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 16 || !value.every(isCommandInputRelativePath)) {
        throw new TypeError("commands.isolatedValidationPaths must list at most 16 literal workspace-relative paths.");
    }
    const paths = (value as string[]).toSorted(compareStrings);
    if (paths.some((entry, index) => paths.slice(0, index).some((other) => entry === other || entry.startsWith(`${other}/`)))) {
        throw new TypeError("commands.isolatedValidationPaths must be unique and non-overlapping.");
    }
    return paths;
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
    }
    return value as readonly string[];
}

function parseScriptWorkers(value: unknown, name: string): WorkspaceScriptWorkers {
    if (!isRecord(value)) throw new TypeError(`${name} must be an object.`);
    assertOnlyKeys(value, ["option", "default"], name);
    const { option, default: count } = value;
    if (typeof option !== "string" || !SCOPE_OPTION_PATTERN.test(option)) {
        throw new TypeError(`${name}.option must be a "--name=" option prefix such as "--test-concurrency=".`);
    }
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > MAX_WORKSPACE_SCRIPT_WORKERS) {
        throw new TypeError(`${name}.default must be an integer from 1 to ${MAX_WORKSPACE_SCRIPT_WORKERS}.`);
    }
    return { option, default: count };
}

function parseScriptScope(value: unknown, scriptName: string, name: string): WorkspaceScriptScope {
    if (!isRecord(value)) throw new TypeError(`${name}.scope must be an object.`);
    assertOnlyKeys(value, ["command", "testNamePatternOption", "workers"], `${name}.scope`);
    const command = value.command;
    if (typeof command !== "string" || !(WORKSPACE_SCOPABLE_COMMANDS as readonly string[]).includes(command)) {
        throw new TypeError(`${name}.scope.command must be one of ${WORKSPACE_SCOPABLE_COMMANDS.join(", ")}.`);
    }
    const option = value.testNamePatternOption;
    if (option !== undefined) {
        if (command !== "test") throw new TypeError(`${name}.scope.testNamePatternOption is valid only for the test command.`);
        if (typeof option !== "string" || !SCOPE_OPTION_PATTERN.test(option)) {
            throw new TypeError(`${name}.scope.testNamePatternOption must be a "--name=" option prefix such as "--test-name-pattern=".`);
        }
    }
    let workers: WorkspaceScriptWorkers | null = null;
    if (value.workers !== undefined) {
        // The budget has to hold for the whole command too, and only the
        // script of the command's own name is what the whole command runs.
        if (command !== "test" || scriptName !== command) {
            throw new TypeError(`${name}.scope.workers is valid only on the "test" script that scopes the test command.`);
        }
        workers = parseScriptWorkers(value.workers, `${name}.scope.workers`);
    }
    return { command: command as WorkspaceScopableCommand, testNamePatternOption: option ?? null, workers };
}

/**
Validate and normalize one declared script entry.
*/
function parseWorkspaceScriptEntry(value: unknown, scriptName: string, name: string): WorkspaceScriptEntry {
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
        scope = parseScriptScope(value.scope, scriptName, name);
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

function parseScripts(value: unknown, name: string): Readonly<Record<string, WorkspaceScriptEntry>> {
    if (!isRecord(value)) throw new TypeError(`${name} must be an object keyed by script name.`);
    const names = Object.keys(value);
    if (names.length > MAX_WORKSPACE_SCRIPTS) throw new TypeError(`${name} may declare at most ${MAX_WORKSPACE_SCRIPTS} scripts.`);
    const scripts: Record<string, WorkspaceScriptEntry> = {};
    for (const scriptName of names) {
        if (!isWorkspaceScriptName(scriptName)) throw new TypeError(`${name} key "${scriptName}" is not a valid manifest script name.`);
        scripts[scriptName] = parseWorkspaceScriptEntry(value[scriptName], scriptName, `${name}.${scriptName}`);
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
    assertOnlyKeys(value, ["scripts", "isolatedValidationPaths"], "commands");
    return {
        scripts: value.scripts === undefined ? {} : parseScripts(value.scripts, "commands.scripts"),
        isolatedValidationPaths: parseIsolatedValidationPaths(value.isolatedValidationPaths)
    };
}
