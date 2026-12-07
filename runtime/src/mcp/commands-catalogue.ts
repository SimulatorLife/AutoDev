/**
The canonical, operator-approved command catalogue.

A catalogue entry says *what* may run; it never says *who* may run it. The
role, workspace and session grants live in the canonical execution contract
and in the Runtime's own admission, and the effective surface is always the
intersection of the two.

Every entry is a fixed executable with a fixed argument vector. The only
model-supplied values are the narrowly typed parameters an entry declares,
and a parameter replaces a *whole* argument element -- it is never spliced
into the middle of one. Nothing declared here is ever handed to a shell.
*/
import { z } from "zod";

/**
A parameter's name, and the placeholder that refers to it in an argument.
*/
const parameterName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/u);
/**
One argument element. A NUL byte is rejected outright: it truncates a C
string, so an argument carrying one would not reach the program the
catalogue describes.
*/
const argvElement = z
    .string()
    .max(8192)
    .refine((value) => !value.includes("\0"), {
        message: "An argument must not contain a NUL byte"
    });
/**
A placeholder is a whole argument element naming exactly one parameter.
*/
const placeholderPattern = /^\{([a-z][a-z0-9_]{0,31})\}$/u;
/**
Whitespace, as the JSON walk skips over it between a token and its colon.
*/
const whitespacePattern = /\s/u;
/**
The execution classes the runtime knows how to confine.
*/
const commandExecutionClasses = ["validation", "workspace_mutation", "dependency_install"] as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;

export function isSafeWorkspaceRelativePath(value: string): boolean {
    if (value.length === 0 || value.startsWith("/") || value.startsWith("~") || value.startsWith("-") || value.includes("\\")) {
        return false;
    }
    if (CONTROL_CHAR_PATTERN.test(value)) return false;
    const segments = value.split("/");
    return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const commandParameterSchema = z.strictObject({
    description: z.string().trim().min(1).max(300),
    minLength: z.number().int().min(0).max(4096),
    maxLength: z.number().int().min(1).max(4096),
    enum: z.array(z.string().min(1).max(256)).min(1).max(32).optional(),
    pattern: z.string().min(1).max(512).optional(),
    forbidLeadingDash: z.boolean().optional(),
    relativePath: z.boolean().optional()
});

/**
A bare executable name, never a path or a dot-directory.
*/
export const commandExecutableNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/u);

const generatedOutputPathSchema = z
    .string()
    .min(1)
    .max(512)
    .refine((value) => {
        const segments = value.split("/");
        return segments.every(
            (segment) =>
                segment !== "" &&
                segment !== "." &&
                segment !== ".." &&
                Array.from(segment).every((character) => {
                    const code = character.charCodeAt(0);
                    return (
                        (code >= 48 && code <= 57) ||
                        (code >= 65 && code <= 90) ||
                        (code >= 97 && code <= 122) ||
                        character === "." ||
                        character === "_" ||
                        character === "-"
                    );
                })
        );
    });
const generatedOutputSchema = z.strictObject({
    path: generatedOutputPathSchema,
    kind: z.enum(["file", "directory"])
});

/**
A workspace entry a command's input observation leaves out: an exact output
the command writes (`file`/`directory`) or a path its confinement denies it
entirely (`isolated`). A workspace digest is meaningful only together with
the exclusions it was computed under.
*/
export const excludedInputSchema = z.strictObject({
    path: generatedOutputPathSchema,
    kind: z.enum(["file", "directory", "isolated"])
});
export type ExcludedInput = z.infer<typeof excludedInputSchema>;
export const MAX_EXCLUDED_INPUTS = 32;

function overlappingGeneratedOutputIndex(paths: readonly string[]): number | null {
    for (const [index, outputPath] of paths.entries()) {
        if (
            paths
                .slice(0, index)
                .some((previous) => outputPath === previous || outputPath.startsWith(`${previous}/`) || previous.startsWith(`${outputPath}/`))
        )
            return index;
    }
    return null;
}

const commandDefinitionSchema = z
    .strictObject({
        description: z.string().trim().min(1).max(500),
        executable: commandExecutableNameSchema,
        args: z.array(argvElement).max(64),
        parameters: z.record(parameterName, commandParameterSchema).default({}),
        timeoutMs: z.number().int().positive().max(900_000),
        executionClass: z.enum(commandExecutionClasses),
        concurrency: z.enum(["exclusive", "read_only"]),
        /**
    Opt-in only for executions whose entire readable workspace inputs can be verified.
    */
        coalescing: z.literal("verified_inputs").optional(),
        /**
    Exact workspace outputs produced by this validation command. The input
    observer checks each path and kind, then excludes only those entries.
    */
        generatedOutputs: z.array(generatedOutputSchema).max(16).optional(),
        /**
    Workspace paths this command can neither read nor write. The Seatbelt
    profile denies them, so incidental activity there (agent scratch, reports
    other commands write) is provably not an input, and the input observer
    excludes them while still rejecting a symbolic link on their path.
    */
        isolatedPaths: z.array(generatedOutputPathSchema).max(16).optional(),
        /**
    Whether the command needs the approved package-registry boundary.

    A command that installs or resolves packages cannot finish without it: the
    sandbox denies the network outright, and the only reachable peer is the
    registry proxy. The need is stated per command rather than inferred from
    the execution class, because the class says what a command may *do* to the
    workspace and the registry is a separate capability.
    */
        requiresPackageRegistry: z.boolean().optional(),
        /**
    Whether the command may serve local IPC: bind, accept and connect on
    loopback TCP, and on Unix sockets inside its own private scratch. A test
    suite that starts real servers needs this. It grants no route off the
    host, no Unix socket outside the execution's scratch and no Mach or other
    host IPC; loopback is the whole host's loopback, because Seatbelt can
    restrict loopback only by port, so the services listening there must
    authenticate their callers.
    */
        allowsLocalListening: z.boolean().optional(),
        /**
    The canonical workspace ids (`owner/repository`) this command may run
    in. An entry without the key runs in every workspace its role holds the
    grant in; an entry with the key runs only in the workspaces it names.
    */
        workspaces: z.array(z.string().min(1).max(200)).max(64).optional()
    })
    .superRefine((definition, context) => {
        if (definition.concurrency === "read_only" && definition.executionClass !== "validation") {
            context.addIssue({
                code: "custom",
                path: ["concurrency"],
                message: "Only validation commands may use read-only confinement"
            });
        }
        if (definition.coalescing && (definition.executionClass !== "validation" || definition.executable === "git")) {
            context.addIssue({
                code: "custom",
                path: ["coalescing"],
                message: "Only explicitly qualified non-Git validation commands can share executions"
            });
        }
        if (definition.generatedOutputs?.length && (definition.executionClass !== "validation" || definition.coalescing !== "verified_inputs")) {
            context.addIssue({
                code: "custom",
                path: ["generatedOutputs"],
                message: "Only verified-input validation commands may declare generated outputs"
            });
        }
        if (definition.isolatedPaths?.length && (definition.executionClass !== "validation" || definition.coalescing !== "verified_inputs")) {
            context.addIssue({
                code: "custom",
                path: ["isolatedPaths"],
                message: "Only verified-input validation commands may declare isolated paths"
            });
        }
        if (definition.allowsLocalListening && definition.executionClass !== "validation") {
            context.addIssue({
                code: "custom",
                path: ["allowsLocalListening"],
                message: "Only validation commands may serve local IPC"
            });
        }
        const generatedPaths = definition.generatedOutputs?.map(({ path }) => path) ?? [];
        const overlappingIndex = overlappingGeneratedOutputIndex([...generatedPaths, ...(definition.isolatedPaths ?? [])]);
        if (overlappingIndex !== null) {
            context.addIssue({
                code: "custom",
                path:
                    overlappingIndex < generatedPaths.length
                        ? ["generatedOutputs", overlappingIndex, "path"]
                        : ["isolatedPaths", overlappingIndex - generatedPaths.length],
                message: "Generated output and isolated paths must be unique and non-overlapping"
            });
        }
        for (const [name, parameter] of Object.entries(definition.parameters)) {
            if (parameter.minLength > parameter.maxLength) {
                context.addIssue({
                    code: "custom",
                    path: ["parameters", name],
                    message: "minLength must not exceed maxLength"
                });
            }
            if (parameter.pattern !== undefined) {
                try {
                    // eslint-disable-next-line security/detect-non-literal-regexp -- operator-approved catalogue pattern validation
                    new RegExp(parameter.pattern, "u");
                } catch {
                    context.addIssue({
                        code: "custom",
                        path: ["parameters", name, "pattern"],
                        message: "pattern must be a valid regular expression"
                    });
                }
            }
            if (parameter.enum !== undefined) {
                const seen = new Set<string>();
                for (const option of parameter.enum) {
                    if (seen.has(option) || option.includes("\0") || option.length < parameter.minLength || option.length > parameter.maxLength) {
                        context.addIssue({
                            code: "custom",
                            path: ["parameters", name, "enum"],
                            message: "enum values must be unique, NUL-free, and within minLength/maxLength"
                        });
                        break;
                    }
                    seen.add(option);
                }
            }
        }
        const declared = new Set(Object.keys(definition.parameters));
        if (declared.size > 16) {
            context.addIssue({
                code: "custom",
                path: ["parameters"],
                message: "A command may declare at most 16 parameters"
            });
        }
        const referenced = new Set<string>();
        for (const [index, element] of definition.args.entries()) {
            const placeholder = placeholderPattern.exec(element);
            if (!placeholder) continue;
            const name = placeholder[1]!;
            if (!declared.has(name)) {
                context.addIssue({
                    code: "custom",
                    path: ["args", index],
                    message: `Argument refers to undeclared parameter "${name}"`
                });
                continue;
            }
            referenced.add(name);
        }
        for (const name of declared) {
            if (!referenced.has(name)) {
                context.addIssue({
                    code: "custom",
                    path: ["parameters", name],
                    message: `Parameter "${name}" is never used by an argument`
                });
            }
        }
    });

const commandCatalogueSchema = z.strictObject({
    version: z.literal(1),
    commands: z
        .record(parameterName, commandDefinitionSchema)
        .refine((commands) => Object.keys(commands).length <= 64, "A catalogue may declare at most 64 commands")
});

export type CommandDefinition = z.infer<typeof commandDefinitionSchema>;
export type CommandCatalogue = z.infer<typeof commandCatalogueSchema>;

/**
Whether a command needs the approved package-registry boundary.

Installing dependencies always does. A command that only resolves packages --
a regression suite that builds a dependency closure, for instance -- declares
it, because a command that cannot reach the registry cannot finish, and a
command that never finishes is a command whose result the caller never sees.
*/
export function isPackageRegistryRequired(definition: CommandDefinition): boolean {
    return definition.executionClass === "dependency_install" || definition.requiresPackageRegistry === true;
}

export function parseCommandCatalogue(input: unknown): CommandCatalogue {
    return commandCatalogueSchema.parse(input);
}

/**
The first object key that appears twice in one object of a JSON text, or
null when every object's keys are distinct.

`JSON.parse` keeps the last of two equal keys and drops the first without a
trace, so a catalogue reviewed by reading its text could grant a different
definition than the one the operator read. The text must already be valid
JSON; this only walks its strings and brackets.
*/
function duplicateJsonKey(text: string): string | null {
    const objects: Array<Set<string> | null> = [];
    let index = 0;
    while (index < text.length) {
        const character = text[index]!;
        if (character === "{") objects.push(new Set());
        else if (character === "[") objects.push(null);
        else if (character === "}" || character === "]") objects.pop();
        else if (character === '"') {
            let end = index + 1;
            while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
            const token = text.slice(index, end + 1);
            index = end + 1;
            while (whitespacePattern.test(text[index] ?? "")) index += 1;
            const keys = objects.at(-1);
            if (keys && text[index] === ":") {
                const key = JSON.parse(token) as string;
                if (keys.has(key)) return key;
                keys.add(key);
            }
            continue;
        }
        index += 1;
    }
    return null;
}

/**
Parse a catalogue's text: valid JSON, no key declared twice in any object,
and a valid catalogue. This is the only reading of a catalogue file, for the
approved copy the backend serves and for the proposal offered for approval.
*/
export function parseCommandCatalogueText(text: string): CommandCatalogue {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new CommandCatalogueError("The command catalogue is not valid JSON.", "INVALID_CATALOGUE");
    }
    const duplicate = duplicateJsonKey(text);
    if (duplicate !== null) {
        throw new CommandCatalogueError(
            `The command catalogue declares "${duplicate.slice(0, 64)}" more than once in one object; ` +
                "only one declaration may be the reviewed one.",
            "DUPLICATE_CATALOGUE_KEY"
        );
    }
    return parseCommandCatalogue(parsed);
}

/**
A rejected catalogue or invocation.

The message is operator-facing and names the offending declaration; it never
echoes a value the caller supplied, because a rejected value may itself be
sensitive.
*/
export class CommandCatalogueError extends Error {
    readonly code: string;

    constructor(message: string, code = "INVALID_COMMAND") {
        super(message);
        this.name = "CommandCatalogueError";
        this.code = code;
    }
}

/**
Resolve the fixed argument vector for one invocation.

Every declared parameter is required: an optional parameter would have to
drop an argument element, and dropping one shifts the vector the catalogue
describes. The input must carry exactly the declared parameters -- an
undeclared one is rejected rather than ignored, so a caller cannot smuggle
an argument past the schema.
*/
export function resolveCommandArguments(definition: CommandDefinition, input: Readonly<Record<string, unknown>>): string[] {
    const validated = commandInputSchema(definition).safeParse(input);
    if (!validated.success) {
        // Do not return Zod's raw messages: invalid values or undeclared
        // parameter names can themselves contain sensitive caller content.
        for (const name of Object.keys(input)) {
            if (!Object.hasOwn(definition.parameters, name)) {
                throw new CommandCatalogueError("Command received an undeclared parameter.", "UNKNOWN_PARAMETER");
            }
        }
        for (const name of Object.keys(definition.parameters)) {
            if (!Object.hasOwn(input, name) || typeof input[name] !== "string") {
                throw new CommandCatalogueError(`Command requires the parameter "${name}".`, "MISSING_PARAMETER");
            }
        }
        throw new CommandCatalogueError("Command parameter violates its declared bounds or contains a NUL byte.", "INVALID_PARAMETER");
    }
    return definition.args.map((element) => {
        const placeholder = placeholderPattern.exec(element);
        return placeholder ? validated.data[placeholder[1]!]! : element;
    });
}

/**
One source for the MCP input schema and parameter validation.
*/
export function commandInputSchema(definition: CommandDefinition) {
    const shape: Record<string, z.ZodType<string>> = {};
    for (const [name, parameter] of Object.entries(definition.parameters)) {
        let field: z.ZodType<string> = z
            .string()
            .min(parameter.minLength)
            .max(parameter.maxLength)
            .refine((value) => !value.includes("\0"), {
                message: "A parameter must not contain a NUL byte"
            });
        if (parameter.forbidLeadingDash) {
            field = field.refine((value) => !value.startsWith("-"), {
                message: "A parameter must not start with '-'"
            });
        }
        if (parameter.relativePath) {
            field = field.refine((value) => isSafeWorkspaceRelativePath(value), {
                message: "A parameter must be a safe workspace-relative path"
            });
        }
        if (parameter.pattern !== undefined) {
            // eslint-disable-next-line security/detect-non-literal-regexp -- operator-approved catalogue pattern
            const regex = new RegExp(parameter.pattern, "u");
            field = field.refine((value) => regex.test(value), {
                message: "A parameter must match its approved pattern"
            });
        }
        if (parameter.enum !== undefined) {
            const allowed = new Set(parameter.enum);
            field = field.refine((value) => allowed.has(value), {
                message: "A parameter must be one of the approved values"
            });
        }
        shape[name] = field.describe(parameter.description);
    }
    return z.strictObject(shape);
}

/**
Public bounded observation failures, never a filesystem path or raw error.
*/
/**
The bounded number of observation passes one measurement may take.
*/
export const OBSERVATION_MAX_ATTEMPTS = 3;

/**
Privacy-safe input classes a failed observation pass reports.
*/
const commandInputClasses = ["source", "dependencies", "vcs", "excluded_path", "cache"] as const;

export const commandInputObservationFailureSchema = z.enum([
    "execution_identity_unavailable",
    "execution_identity_changed",
    "entry_limit",
    "byte_limit",
    "uncovered_link",
    "unsupported_input",
    "input_changed",
    "filesystem_inaccessible",
    "filesystem_error",
    "resource_exhausted",
    "sandbox_unavailable",
    "observation_error",
    "observation_timeout",
    "observation_cancelled",
    "observation_capacity",
    "observation_failed"
]);
export type CommandInputObservationFailure = z.infer<typeof commandInputObservationFailureSchema>;

export const commandInputObservationDiagnosticsSchema = z.strictObject({
    purpose: z.enum(["command_coalescing", "goal_validation", "command_coalescing_and_goal_validation"]),
    stage: z.enum(["execution_identity", "probe_start", "coverage", "hash", "recheck", "complete", "capacity"]),
    classification: z.enum([
        "none",
        "filesystem_access",
        "filesystem_race",
        "filesystem_failure",
        "resource_limit",
        "sandbox_unavailable",
        "capacity_limit",
        "unknown"
    ]),
    elapsedMs: z.number().int().nonnegative().max(45_000),
    entriesInspected: z.number().int().nonnegative().max(225_000),
    bytesProcessed: z
        .number()
        .int()
        .nonnegative()
        .max(16 * 1024 ** 3),
    cacheHits: z.number().int().nonnegative().max(225_000),
    cacheMisses: z.number().int().nonnegative().max(225_000),
    /**
  Observation passes this measurement took. A pass that met a concurrent
  change is repeated a bounded number of times; the last pass decides.
  */
    attempts: z.number().int().min(1).max(OBSERVATION_MAX_ATTEMPTS).optional(),
    /**
  Which kind of input a failed pass stopped at -- never the path itself.
  */
    inputClass: z.enum(commandInputClasses).optional()
});
export type CommandInputObservationDiagnostics = z.infer<typeof commandInputObservationDiagnosticsSchema>;

export const commandResultSchema = z.strictObject({
    commandId: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
    status: z.enum([
        // Not a settlement: a hosted ChatGPT call answers with this snapshot
        // when its command outlives the tunnel's request deadline. The run
        // continues and an identical call returns its terminal result.
        "running",
        "succeeded",
        "failed",
        "cancelled",
        "timed_out",
        "output_limit",
        // The approved executable could not be started: no process ran, so
        // there is no exit status to report.
        "startup_failure",
        "infrastructure_error"
    ]),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().nonnegative(),
    stdout: z.string(),
    stderr: z.string(),
    outputTruncated: z.boolean(),
    /**
  Process status is independent of whether its input revision stayed stable.
  */
    inputFreshness: z.enum(["unchanged", "changed", "unverified"]).optional(),
    workspaceRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
    /**
  The exclusions `workspaceRevision` was computed under.
  */
    workspaceExclusions: z.array(excludedInputSchema).max(MAX_EXCLUDED_INPUTS).optional(),
    inputObservationFailure: commandInputObservationFailureSchema.optional(),
    inputObservationDiagnostics: z.array(commandInputObservationDiagnosticsSchema).max(2).optional(),
    cleanupVerified: z.boolean().optional(),
    workspaceMayHaveChanged: z.boolean().optional(),
    settledAt: z.iso.datetime().optional(),
    /**
  Stable native task identifier for a hosted command execution, carried on both
  `running` receipts and the matching settled result so hosted clients that drop
  `_meta` can verify rejoin identity.
  */
    executionId: z.string().min(1).max(128).optional(),
    /**
  Bounded live progress summary while `status === "running"` (elapsed time,
  captured byte counts, last activity, subprocess diagnostics, and output tail).
  */
    progress: z.string().max(1500).optional(),
    /**
  Approved execution deadline in milliseconds when reported on a `running`
  hosted receipt.
  */
    deadlineMs: z.number().int().positive().optional()
});
export type CommandResult = z.infer<typeof commandResultSchema>;

/**
The workspace entries a command's input observation leaves out, in the one
canonical order every comparison of workspace digests uses.
*/
export function excludedInputsOf(definition: Pick<CommandDefinition, "generatedOutputs" | "isolatedPaths">): readonly ExcludedInput[] {
    return [
        ...(definition.generatedOutputs ?? []),
        ...(definition.isolatedPaths ?? []).map((isolatedPath) => ({ path: isolatedPath, kind: "isolated" as const }))
    ];
}

export function isWorkspaceChangePossible(result: CommandResult, isReadOnly: boolean): boolean {
    return !isReadOnly && result.status !== "startup_failure" && result.inputFreshness !== "unchanged";
}
