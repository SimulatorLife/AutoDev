/**
The canonical command catalogue.

A catalogue entry says *what* may run; it never says *who* may run it. The
role, workspace and session grants live in the canonical execution contract
and in the Runtime's own admission, and the effective surface is always the
intersection of the two.

Every entry is a fixed executable with a fixed argument template. The only
model-supplied values are the narrowly typed options and the shared scope
selectors (`workspaces`, `paths`) an entry declares. A value always becomes
a *whole* argument element, or the value of one declared `--option=` prefix;
it is never spliced into the middle of another argument, and a positional
value only ever follows an end-of-options `--`. Nothing declared here is ever
handed to a shell.
*/
import { compareStrings, hasControlCharacters, isCommandInputRelativePath, isHomeRelativeRoot } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { sha256Hex } from "../shared/secure-digest.ts";
import { type GitHubOperation, isSafeGitBranchName } from "./commands-github-policy.ts";

/**
A command's name: its MCP tool name.
*/
const commandName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/u);
/**
An option's name, and the placeholder that refers to it in an argument.
*/
const parameterName = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,31}$/u);
export const HOSTED_COMMAND_SUBMISSION_KEY = "idempotencyKey";
/**
Maximum UTF-8 bytes of a catalogue that a Runtime can serve.
*/
export const MAX_CATALOGUE_BYTES = 1024 * 1024;

export function assertCommandCatalogueSize(bytes: number): void {
    if (bytes > MAX_CATALOGUE_BYTES) throw new CommandCatalogueError("The command catalogue exceeds its size limit.", "INVALID_CATALOGUE");
}
/**
Native terminal receipt metadata: the scheduler proved no subprocess was launched.
*/
export const COMMAND_NO_PROCESS_LAUNCH_META = "autodev/command-no-process-launch";
export const hostedCommandSubmissionKeySchema = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u)
    .describe("Unique key for a new hosted command submission; reuse the same key and arguments only to recover that execution.");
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
const placeholderPattern = /^\{([a-z][a-zA-Z0-9_]{0,31})\}$/u;
/**
Whitespace, as the JSON walk skips over it between a token and its colon.
*/
const whitespacePattern = /\s/u;
/**
The execution classes the runtime knows how to confine.
*/
const commandExecutionClasses = ["validation", "workspace_mutation", "dependency_install", "host_install"] as const;
/**
What the broker runs after a `host_install` command settles successfully.
*/
const commandPostSettleActions = ["service_restart"] as const;
/**
A home-relative directory a `host_install` command may write: plain segments,
never absolute, `~` or `..`; exactly `.` is the whole home.
*/
/**
Whether the broker could start a settled command's post-settle action.
*/
const postSettleStatuses = ["scheduled", "failed"] as const;
export type PostSettleStatus = (typeof postSettleStatuses)[number];

const homeRelativeRootSchema = z.string().refine(isHomeRelativeRoot, { message: "A host write root must be a plain home-relative directory" });

/**
Bounds on a result's recorded selection: resolved workspaces can include
dependents beyond those selected.
*/
const MAX_SELECTED_PATH_LENGTH_BOUND = 1024;
const MAX_WORKSPACE_PACKAGES_BOUND = 256;
const selectedOptionSchema = z.union([z.string().max(4096), z.boolean()]);

/**
Whether a value is a lexically safe workspace-relative path: no absolute,
home-relative, backslashed, empty, `.` or `..` segment. Callers normalize
before checking; this never consults the filesystem.

A name that starts with `-` is a legitimate file name, not an option: the
catalogue only ever places a path after an end-of-options `--` or inside a
declared `--name=` prefix, so it can never be read as an option.
*/
export function isSafeWorkspaceRelativePath(value: string): boolean {
    if (value.length === 0 || value.startsWith("/") || value.startsWith("~") || value.includes("\\") || hasControlCharacters(value)) return false;
    const segments = value.split("/");
    return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const enumValueSchema = z.string().min(1).max(256);
const enumValuesSchema = z.array(enumValueSchema).min(1).max(32);
const pathKindsSchema = z
    .array(z.enum(["file", "directory"]))
    .min(1)
    .max(2);
const selectedValueSchema = z.string().max(MAX_SELECTED_PATH_LENGTH_BOUND);

/**
A typed, operation-specific option. A `string` option is a bounded value; a
`boolean` option only switches declared literal arguments on.
*/
const commandParameterSchema = z.discriminatedUnion("type", [
    z.strictObject({
        type: z.literal("string").default("string"),
        description: z.string().trim().min(1).max(300),
        optional: z.boolean().optional(),
        minLength: z.number().int().min(0).max(4096),
        maxLength: z.number().int().min(1).max(4096),
        enum: enumValuesSchema.optional(),
        pattern: z.string().min(1).max(512).optional(),
        forbidLeadingDash: z.boolean().optional(),
        /**
    The option says how much of the host a run may use, never what it
    covers, so it is no part of the run's recorded selection.
    */
        resourceBudget: z.literal(true).optional()
    }),
    z.strictObject({
        type: z.literal("boolean"),
        description: z.string().trim().min(1).max(300)
    })
]);
type CommandParameter = z.infer<typeof commandParameterSchema>;

/**
The shared scope selector names. Their contracts (normalization, containment,
symbolic-link and existence checks, workspace-package resolution) are defined
once, in `command-invocation.ts`; a catalogue entry only says which ones it
supports and how its operation uses them.
*/
const COMMAND_SELECTOR_NAMES = ["workspaces", "paths"] as const;
type CommandSelectorName = (typeof COMMAND_SELECTOR_NAMES)[number];
const MAX_SELECTED_WORKSPACES = 16;
const MAX_SELECTED_PATHS = 64;
const MAX_SELECTED_PATH_LENGTH = MAX_SELECTED_PATH_LENGTH_BOUND;
/**
The bound on one call's argument elements (keys plus list items) the MCP
server enforces: every option plus full selector lists.
*/
export const MAX_COMMAND_INPUT_ELEMENTS = 16 + 2 + MAX_SELECTED_WORKSPACES + MAX_SELECTED_PATHS;

const commandSelectorsSchema = z
    .strictObject({
        /**
    pnpm workspace packages, named by package directory (`.` for the root)
    or package name. `includeDependents` adds every package that depends on
    a selected one (transitively, and the root package, which aggregates the
    workspace), so a scoped check never covers less than the change needs.
    */
        workspaces: z
            .strictObject({
                description: z.string().trim().min(1).max(300),
                includeDependents: z.boolean().optional(),
                maxItems: z.number().int().min(1).max(MAX_SELECTED_WORKSPACES).optional()
            })
            .optional(),
        /**
    Workspace-relative files or directories. `mustExist` requires each to
    exist with one of `kinds`; Git operations leave it off so deleted paths
    stay addressable. `toWorkspaces` resolves each path to its owning
    workspace package instead of passing it on.
    */
        paths: z
            .strictObject({
                description: z.string().trim().min(1).max(300),
                kinds: pathKindsSchema,
                mustExist: z.boolean(),
                minItems: z.number().int().min(0).max(1).optional(),
                maxItems: z.number().int().min(1).max(MAX_SELECTED_PATHS).optional(),
                toWorkspaces: z.boolean().optional()
            })
            .optional()
    })
    .optional();
export type CommandSelectors = NonNullable<z.infer<typeof commandSelectorsSchema>>;

/**
One element of an argument template:

- a literal string, or `{name}` naming a *required* string option;
- `{ each, prefix?, suffix? }`: one element per selected value of a selector or a
  string option (none when it is absent). Literal prefixes and suffixes stay in
  the same argument; without a `--name=` prefix the values are positional and
  must follow an end-of-options `--`, except selected paths with the `./`
  prefix, which no tool reads as an option (for tools such as Vitest that
  treat everything after `--` as something other than a file filter);
- `{ when, equals?, args, otherwise? }`: `args` when any named option or
  selector is present (a boolean is present when true; with `equals`, the
  single named enum option must have that value), else `otherwise`.
*/
type CommandArgumentTemplate =
    | string
    | { readonly each: string; readonly prefix?: string | undefined; readonly suffix?: string | undefined }
    | {
          readonly when: readonly string[];
          readonly equals?: string | undefined;
          readonly args: readonly CommandArgumentTemplate[];
          readonly otherwise?: readonly CommandArgumentTemplate[] | undefined;
      };
const RELATIVE_PATH_PREFIX = "./";
const optionPrefixPattern = /^--[a-z][a-z0-9-]{0,63}=[A-Za-z0-9_./-]{0,64}$/u;
const argumentSuffixPattern = /^[A-Za-z0-9_.-]{1,32}$/u;
const referenceName = z.union([parameterName, z.enum(COMMAND_SELECTOR_NAMES)]);
const argumentPrefixSchema = z.union([z.string().regex(optionPrefixPattern), z.literal(RELATIVE_PATH_PREFIX)]);
const argumentTemplateSchema: z.ZodType<CommandArgumentTemplate> = z.lazy(() =>
    z.union([
        argvElement,
        z.strictObject({
            each: referenceName,
            prefix: argumentPrefixSchema.optional(),
            suffix: z.string().regex(argumentSuffixPattern).optional()
        }),
        z.strictObject({
            when: z.array(referenceName).min(1).max(8),
            equals: z.string().min(1).max(256).optional(),
            args: z.array(argumentTemplateSchema).max(32),
            otherwise: z.array(argumentTemplateSchema).max(32).optional()
        })
    ])
);
const MAX_TEMPLATE_DEPTH = 3;

/**
A bare executable name, never a path or a dot-directory.
*/
export const commandExecutableNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/u);

export const generatedOutputPathSchema = z.string().refine(isCommandInputRelativePath);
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
const excludedInputSchema = z.strictObject({
    path: generatedOutputPathSchema,
    kind: z.enum(["file", "directory", "isolated"])
});
export type ExcludedInput = z.infer<typeof excludedInputSchema>;
const MAX_EXCLUDED_INPUTS = 32;
const MAX_TOOLCHAIN_COVERAGE_PATHS = 64;
const MAX_COVERAGE_ROOTS = 2048;

const commandAwareCoverageSchema = z.strictObject({
    /**
    Normalized package directories selected by the admitted command.
    */
    workspaceSelection: z.array(generatedOutputPathSchema).min(1).max(MAX_SELECTED_WORKSPACES),
    /**
    Installed dependency directories outside the command workspace.
    */
    externalRoots: z.array(z.string().min(1).max(4096)).max(MAX_COVERAGE_ROOTS),
    /**
    Current installed transitive dependency-resolution graph.
    */
    dependencyClosure: z.string().regex(/^[a-f0-9]{64}$/u),
    /**
    Toolchain roots admitted by the same Seatbelt profile.
    */
    toolchainRoots: z.array(z.string().min(1).max(1024)).max(MAX_TOOLCHAIN_COVERAGE_PATHS),
    /**
    Digest of the exact workspace and installed-dependency read roots enforced by Seatbelt.
    */
    enforcedBoundary: z.string().regex(/^[a-f0-9]{64}$/u)
});

const MAX_COVERAGE_ROOT_PATH_LENGTH = 1024;

/**
A workspace-relative input the coverage names. "." is the workspace root
itself; every other value names a file or directory below it.

The observer reads these from the tree, and nobody writes them in a
configuration file, so a root may have any name an installed package has: a
package manager's store names its directories `@scope+name@1.0.0`.
*/
const coverageRootPathSchema = z
    .string()
    .max(MAX_COVERAGE_ROOT_PATH_LENGTH)
    .refine((value) => value === "." || (!hasControlCharacters(value) && value.split("/").every((segment) => !["", ".", ".."].includes(segment))));

/**
The exact inputs one command's revision covers: the workspace-relative
subtrees and files it observes, and the workspace entries it leaves out.

The descriptor is what makes a revision independently re-observable. Two
observations of the same coverage are comparable; a revision of a different
coverage is not comparable to either, so a check is revalidated against the
coverage it was measured under rather than against a whole workspace that
may have changed in unrelated places.
*/
export const commandInputCoverageSchema = z.strictObject({
    version: z.literal(1),
    /**
    The covered inputs, workspace-relative and canonically ordered.
    */
    roots: z.array(coverageRootPathSchema).min(1).max(MAX_COVERAGE_ROOTS),
    /**
    The workspace entries this coverage leaves out.
    */
    excluded: z.array(excludedInputSchema).max(MAX_EXCLUDED_INPUTS),
    /**
    The toolchain the run used, outside the workspace: the trusted
    executables and the reviewed toolchain roots. Their identity is part of
    the revision, so a replaced toolchain cannot keep an earlier pass valid.
    */
    toolchain: z.array(z.string().min(1).max(1024)).max(MAX_TOOLCHAIN_COVERAGE_PATHS).optional(),
    /**
    Command-aware provenance for a partial root set. Legacy descriptors do
    not carry this proof and remain ineligible for partial re-observation.
    */
    commandAware: commandAwareCoverageSchema.optional()
});
export type CommandInputCoverage = z.infer<typeof commandInputCoverageSchema>;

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

interface FixedGitHubDefinition {
    readonly executable: string;
    readonly args: readonly CommandArgumentTemplate[];
    readonly gitHubTransport?: GitHubOperation | undefined;
    readonly executionClass: (typeof commandExecutionClasses)[number];
    readonly concurrency: "exclusive" | "read_only";
    readonly coalescing?: "verified_inputs" | undefined;
    readonly requiresPackageRegistry?: boolean | undefined;
    readonly allowsLocalListening?: boolean | undefined;
    readonly parameters: Readonly<Record<string, CommandParameter>>;
}

function isFixedGitHubDefinition(definition: FixedGitHubDefinition): boolean {
    const branch = definition.parameters.branch;
    return (
        definition.executable === "git" &&
        definition.executionClass === "workspace_mutation" &&
        definition.concurrency === "exclusive" &&
        definition.coalescing === undefined &&
        definition.requiresPackageRegistry !== true &&
        definition.allowsLocalListening !== true &&
        Object.keys(definition.parameters).length === 1 &&
        branch?.type === "string" &&
        branch.optional !== true &&
        branch.minLength >= 1 &&
        branch.maxLength <= 128 &&
        definition.args.length === 3 &&
        definition.args[0] === definition.gitHubTransport &&
        definition.args[1] === "--" &&
        definition.args[2] === "{branch}"
    );
}

const commandDefinitionSchema = z
    .strictObject({
        description: z.string().trim().min(1).max(500),
        executable: commandExecutableNameSchema,
        args: z.array(argumentTemplateSchema).max(64),
        parameters: z.record(parameterName, commandParameterSchema).default({}),
        selectors: commandSelectorsSchema,
        /**
    Groups of options/selectors of which a call must supply exactly one,
    where an operation has no safe whole-workspace default.
    */
        exactlyOneOf: z.array(referenceName).min(2).max(4).optional(),
        timeoutMs: z.number().int().positive().max(900_000),
        executionClass: z.enum(commandExecutionClasses),
        concurrency: z.enum(["exclusive", "read_only"]),
        /**
    Opt-in only for executions whose entire readable workspace inputs can be verified.
    */
        coalescing: z.literal("verified_inputs").optional(),
        /**
    A qualified validation can use an initially empty execution-private cache.
    The persistent workspace cache is then outside its read/write boundary.
    */
        cacheScope: z.literal("execution").optional(),
        /**
    Declared generated files or directories that are not inputs to ordinary
    validation. The observer checks each path and kind; explicit selections
    inside a generated output make that output an input for the call.
    */
        generatedOutputs: z.array(generatedOutputSchema).max(16).optional(),
        /**
    Workspace paths this command can neither read nor write. The Seatbelt
    profile denies them, so incidental activity there is provably not an
    input. The observer excludes them while still rejecting a symbolic link
    on their path.
    */
        isolatedPaths: z.array(generatedOutputPathSchema).max(16).optional(),
        /**
    Whether the command needs the configured package-registry boundary.

    A command that installs or resolves packages cannot finish without it: the
    sandbox denies the network outright, and the only reachable peer is the
    registry proxy. The need is stated per command rather than inferred from
    the execution class, because the class says what a command may *do* to the
    workspace and the registry is a separate capability.
    */
        requiresPackageRegistry: z.boolean().optional(),
        /**
    The trusted broker must provide a one-execution GitHub transport for this
    operation. Only the canonical git_push and git_fetch may declare one.
    */
        gitHubTransport: z.enum(["push", "fetch"]).optional(),
        /**
    Whether the command may serve local IPC: bind, accept and connect on
    loopback TCP, and on Unix sockets inside its own private scratch. Tests
    and builds with local worker processes may need this. It grants no route off the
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
        workspaces: z.array(z.string().min(1).max(200)).max(64).optional(),
        /**
    The home-relative directories a `host_install` command may read and
    write, besides its workspace. Every other host path stays denied, and
    the Workspaces records are denied even inside these roots.
    */
        hostWriteRoots: z.array(homeRelativeRootSchema).min(1).max(16).optional(),
        /**
    What the broker runs once a `host_install` command has succeeded and
    settled: `service_restart` restarts the Runtime's services, including the
    gateway serving the call, which cannot happen while the call runs.
    */
        postSettle: z.enum(commandPostSettleActions).optional()
    })
    .superRefine((definition, context) => {
        const isHostInstall = definition.executionClass === "host_install";
        if (definition.gitHubTransport && !isFixedGitHubDefinition(definition)) {
            context.addIssue({
                code: "custom",
                path: ["gitHubTransport"],
                message: "The GitHub transport is limited to one exclusive push or fetch with one required branch parameter"
            });
        }
        if (isHostInstall !== (definition.hostWriteRoots !== undefined)) {
            context.addIssue({
                code: "custom",
                path: ["hostWriteRoots"],
                message: "Exactly the host_install commands declare host write roots"
            });
        }
        if (!isHostInstall && definition.postSettle !== undefined) {
            context.addIssue({
                code: "custom",
                path: ["postSettle"],
                message: "Only host_install commands may run a post-settle action"
            });
        }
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
        if (definition.isolatedPaths?.length && definition.executionClass !== "validation") {
            context.addIssue({
                code: "custom",
                path: ["isolatedPaths"],
                message: "Only validation commands may declare isolated paths"
            });
        }
        if (
            definition.allowsLocalListening &&
            (definition.executable === "git" || (definition.executionClass !== "validation" && definition.executionClass !== "workspace_mutation"))
        ) {
            context.addIssue({
                code: "custom",
                path: ["allowsLocalListening"],
                message: "Only non-Git validation and workspace mutation commands may serve explicitly declared local IPC"
            });
        }
    })
    .superRefine((definition, context) => {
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
        const validateParameter = (name: string, parameter: CommandParameter): void => {
            if (parameter.type === "boolean") return;
            if (parameter.minLength > parameter.maxLength) {
                context.addIssue({
                    code: "custom",
                    path: ["parameters", name],
                    message: "minLength must not exceed maxLength"
                });
            }
            if (parameter.pattern !== undefined) {
                try {
                    new RegExp(parameter.pattern, "u");
                } catch {
                    context.addIssue({
                        code: "custom",
                        path: ["parameters", name, "pattern"],
                        message: "pattern must be a valid regular expression"
                    });
                }
            }
            if (parameter.enum === undefined) return;
            const seen = new Set<string>();
            for (const option of parameter.enum) {
                if (seen.has(option) || option.includes("\0") || option.length < parameter.minLength || option.length > parameter.maxLength) {
                    context.addIssue({
                        code: "custom",
                        path: ["parameters", name, "enum"],
                        message: "enum values must be unique, NUL-free, and within minLength/maxLength"
                    });
                    return;
                }
                seen.add(option);
            }
        };
        for (const [name, parameter] of Object.entries(definition.parameters)) {
            validateParameter(name, parameter);
        }
        if (Object.keys(definition.parameters).length > 16) {
            context.addIssue({
                code: "custom",
                path: ["parameters"],
                message: "A command may declare at most 16 parameters"
            });
        }
        for (const issue of argumentTemplateIssues(definition)) context.addIssue({ code: "custom", ...issue });
    })
    .superRefine((definition, context) => {
        if (Object.hasOwn(definition.parameters, HOSTED_COMMAND_SUBMISSION_KEY)) {
            context.addIssue({
                code: "custom",
                path: ["parameters", HOSTED_COMMAND_SUBMISSION_KEY],
                message: "The hosted command submission key is reserved for execution identity."
            });
        }
        if (definition.cacheScope && definition.executionClass !== "validation") {
            context.addIssue({
                code: "custom",
                path: ["cacheScope"],
                message: "Only validation commands may use execution-private caches"
            });
        }
    });

type TemplateIssue = { path: Array<string | number>; message: string };

/**
What one walk of an argument template knows and has found.
*/
interface TemplateCheck {
    readonly parameters: Readonly<Record<string, CommandParameter>>;
    readonly selectors: CommandSelectors;
    readonly referenced: Set<string>;
    readonly issues: TemplateIssue[];
}

function isSelectorName(name: string): name is CommandSelectorName {
    return name === "workspaces" || name === "paths";
}

function declaredParameter(check: TemplateCheck, name: string): CommandParameter | undefined {
    return Object.hasOwn(check.parameters, name) ? check.parameters[name] : undefined;
}

function isDeclaredReference(check: TemplateCheck, name: string): boolean {
    const declaration = isSelectorName(name) ? check.selectors[name] : declaredParameter(check, name);
    return declaration !== undefined;
}

function checkLiteralTemplate(check: TemplateCheck, template: string, where: Array<string | number>): void {
    const placeholder = placeholderPattern.exec(template);
    if (!placeholder) return;
    const name = placeholder[1]!;
    const parameter = declaredParameter(check, name);
    check.referenced.add(name);
    if (parameter?.type !== "string" || parameter.optional) {
        check.issues.push({ path: where, message: `Argument "{${name}}" must name a required string parameter` });
    }
}

function checkEachTemplate(
    check: TemplateCheck,
    template: { readonly each: string; readonly prefix?: string | undefined },
    where: Array<string | number>,
    isAfterEnd: boolean
): void {
    check.referenced.add(template.each);
    if (!isDeclaredReference(check, template.each) || declaredParameter(check, template.each)?.type === "boolean") {
        check.issues.push({ path: where, message: `Argument expands undeclared or boolean "${template.each}"` });
    } else if (template.each === "paths" && check.selectors.paths?.toWorkspaces) {
        check.issues.push({ path: where, message: "Paths resolved to workspaces are passed as workspaces" });
    } else if (template.prefix === RELATIVE_PATH_PREFIX && template.each !== "paths") {
        check.issues.push({ path: where, message: `Only selected paths take the "${RELATIVE_PATH_PREFIX}" prefix` });
    } else if (!isAfterEnd && template.prefix === undefined) {
        check.issues.push({ path: where, message: "Positional values must follow an end-of-options '--'" });
    }
}

function checkConditionTemplate(
    check: TemplateCheck,
    template: Extract<CommandArgumentTemplate, { when: readonly string[] }>,
    where: Array<string | number>
): void {
    for (const name of template.when) {
        check.referenced.add(name);
        if (!isDeclaredReference(check, name)) check.issues.push({ path: [...where, "when"], message: `Condition names undeclared "${name}"` });
    }
    if (template.equals === undefined) return;
    const parameter = template.when.length === 1 ? declaredParameter(check, template.when[0]!) : undefined;
    if (parameter?.type !== "string" || !parameter.enum?.includes(template.equals)) {
        check.issues.push({ path: [...where, "equals"], message: "equals must name one value of a single enum parameter" });
    }
}

/**
Check one template sequence and return whether an end-of-options `--` has
been passed on every path through it.
*/
function hasEndOfOptions(
    check: TemplateCheck,
    templates: readonly CommandArgumentTemplate[],
    at: Array<string | number>,
    depth: number,
    isAfterEndOfOptions: boolean
): boolean {
    let isAfterEnd = isAfterEndOfOptions;
    for (const [index, template] of templates.entries()) {
        const where = [...at, index];
        if (typeof template === "string") {
            checkLiteralTemplate(check, template, where);
            isAfterEnd ||= template === "--";
        } else if ("each" in template) {
            checkEachTemplate(check, template, where, isAfterEnd);
        } else if (depth >= MAX_TEMPLATE_DEPTH) {
            check.issues.push({ path: where, message: `Argument templates nest at most ${MAX_TEMPLATE_DEPTH} levels` });
        } else {
            checkConditionTemplate(check, template, where);
            const isEndAfterArguments = hasEndOfOptions(check, template.args, [...where, "args"], depth + 1, isAfterEnd);
            const isEndAfterOtherwise = hasEndOfOptions(check, template.otherwise ?? [], [...where, "otherwise"], depth + 1, isAfterEnd);
            isAfterEnd = isEndAfterArguments && isEndAfterOtherwise;
        }
    }
    return isAfterEnd;
}

/**
Every way an entry's argument template can disagree with its declarations.
*/
function argumentTemplateIssues(definition: Pick<CommandDefinitionShape, "args" | "parameters" | "selectors" | "exactlyOneOf">): TemplateIssue[] {
    const selectors = definition.selectors ?? {};
    const check: TemplateCheck = { parameters: definition.parameters, selectors, referenced: new Set(), issues: [] };
    if (selectors.paths?.toWorkspaces && !selectors.workspaces) {
        check.issues.push({
            path: ["selectors", "paths", "toWorkspaces"],
            message: "Resolving paths to workspaces requires the workspaces selector"
        });
    }
    hasEndOfOptions(check, definition.args, ["args"], 1, false);
    const exclusive = definition.exactlyOneOf ?? [];
    for (const name of exclusive) {
        check.referenced.add(name);
        if (!isDeclaredReference(check, name)) check.issues.push({ path: ["exactlyOneOf"], message: `exactlyOneOf names undeclared "${name}"` });
    }
    const declaredSelectors = COMMAND_SELECTOR_NAMES.filter((selector) => selectors[selector]);
    const declared = [...Object.keys(definition.parameters), ...declaredSelectors];
    for (const name of declared) {
        if (!check.referenced.has(name)) {
            check.issues.push({ path: [isSelectorName(name) ? "selectors" : "parameters", name], message: `"${name}" is never used` });
        }
    }
    return check.issues;
}

const GITHUB_COMMANDS: ReadonlyMap<string, GitHubOperation> = new Map([
    ["git_push", "push"],
    ["git_fetch", "fetch"]
]);

const commandMapSchema = z
    .record(commandName, commandDefinitionSchema)
    .refine((commands) => Object.keys(commands).length <= 64, "A catalogue may declare at most 64 commands")
    .refine(
        (commands) =>
            Object.entries(commands).every(
                ([name, definition]) =>
                    (name.startsWith("git_") ? definition.executable === "git" : definition.executable !== "git") &&
                    GITHUB_COMMANDS.get(name) === definition.gitHubTransport
            ),
        "Exactly the commands that run git are named git_*, and only git_push and git_fetch declare their GitHub transport"
    );

const commandProfileNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

const commandCatalogueSchema = z.strictObject({
    version: z.literal(1),
    commands: commandMapSchema,
    profiles: z
        .record(commandProfileNameSchema, commandMapSchema)
        .refine((profiles) => Object.keys(profiles).length <= 16, "A catalogue may declare at most 16 profiles")
        .optional()
});

export type CommandDefinition = z.infer<typeof commandDefinitionSchema>;
interface CommandDefinitionShape {
    readonly args: readonly CommandArgumentTemplate[];
    readonly parameters: Readonly<Record<string, CommandParameter>>;
    readonly selectors?: CommandSelectors | undefined;
    readonly exactlyOneOf?: readonly string[] | undefined;
}
export type CommandCatalogue = z.infer<typeof commandCatalogueSchema>;

/**
Resolve the effective command definitions for an optional named profile by
merging universal top-level commands with the reviewed profile overlay.
*/
export function resolveProfileCommands(catalogue: CommandCatalogue, profile?: string | null): Readonly<Record<string, CommandDefinition>> {
    if (profile === undefined || profile === null) {
        return catalogue.commands;
    }
    const normalized = profile.trim();
    if (!normalized) {
        return catalogue.commands;
    }
    const overlay = catalogue.profiles?.[normalized];
    if (!overlay) {
        if (normalized === "none") {
            return catalogue.commands;
        }
        throw new CommandCatalogueError(`Command profile "${normalized}" is not in the catalogue.`, "UNKNOWN_PROFILE");
    }
    return {
        ...catalogue.commands,
        ...overlay
    };
}

/**
Whether a command needs the configured package-registry boundary.

Installing dependencies always does. A command that only resolves packages --
a regression suite that builds a dependency closure, for instance -- declares
it, because a command that cannot reach the registry cannot finish, and a
command that never finishes is a command whose result the caller never sees.
*/
/**
Whether a command's runs are goal evidence. Git operations (`git_*`, the
only commands that run `git`) are version-control inspection and
bookkeeping; every other catalogued command is a project check or tool whose
outcome a goal records as an independent observation.
*/
export function isGoalEvidenceCommand(commandId: string): boolean {
    return !commandId.startsWith(GIT_COMMAND_PREFIX);
}
const GIT_COMMAND_PREFIX = "git_";

/**
A literal deletion is a mutation, not an input-validation operation. Its
process outcome and mutation settlement are still recorded, but a full
pre/post input revision cannot establish a meaningful validation pass for
it. The mutation journal must independently invalidate affected evidence.
*/
export function requiresGoalInputObservation(commandId: string, definition: CommandDefinition): boolean {
    return isGoalEvidenceCommand(commandId) && definition.executionClass !== "dependency_install" && definition.executable !== "rm";
}

export function isPackageRegistryRequired(definition: CommandDefinition): boolean {
    return definition.executionClass === "dependency_install" || definition.requiresPackageRegistry === true;
}

/**
Validate one command definition the Runtime assembles from catalogued parts
(a profile's script runner and a declared workspace script).
*/
export function parseCommandDefinition(input: unknown): CommandDefinition {
    return commandDefinitionSchema.parse(input);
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
            const { end, token } = readJsonString(text, index);
            index = end + 1;
            while (whitespacePattern.test(text[index] ?? "")) index += 1;
            const duplicate = declaredJsonKey(text, index, token, objects.at(-1));
            if (duplicate !== null) return duplicate;
            continue;
        }
        index += 1;
    }
    return null;
}

/**
The JSON string that starts at `start`, and the index just past its closing
quote.
*/
function readJsonString(text: string, start: number): { end: number; token: string } {
    let end = start + 1;
    while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
    return { end, token: text.slice(start, end + 1) };
}

/**
The key a JSON string declares twice, or null when it declares no key or
declares one the enclosing object has not seen.
*/
function declaredJsonKey(text: string, index: number, token: string, keys: Set<string> | null | undefined): string | null {
    if (!keys || text[index] !== ":") return null;
    const key = JSON.parse(token) as string;
    if (keys.has(key)) return key;
    keys.add(key);
    return null;
}

/**
Parse a catalogue's text: valid JSON, no key declared twice in any object,
and a valid catalogue. This is the only reading of a catalogue file, for the
installed copy the backend serves and for the checkout's copy the installer
installs.
*/
export function parseCommandCatalogueText(text: string): CommandCatalogue {
    assertCommandCatalogueSize(Buffer.byteLength(text));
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
One call's validated input, before its selectors are resolved against the
workspace: option values by name, and the raw selector lists.
*/
export interface CommandInputValues {
    readonly options: Readonly<Record<string, string | boolean>>;
    readonly workspaces?: readonly string[];
    readonly paths?: readonly string[];
}

/**
The resolved values one invocation's argument template expands: options,
and the normalized, workspace-checked selector values.
*/
export interface ResolvedCommandValues {
    readonly options: Readonly<Record<string, string | boolean>>;
    readonly workspaces: readonly string[];
    readonly paths: readonly string[];
}

/**
Validate one call's input against the entry's declared options and
selectors. An undeclared key is rejected rather than ignored, so a caller
cannot smuggle an argument past the schema, and an empty selector list is
rejected rather than read as "everything".
*/
export function parseCommandInput(definition: CommandDefinition, input: Readonly<Record<string, unknown>>): CommandInputValues {
    const validated = commandInputSchema(definition).safeParse(input);
    if (!validated.success) {
        // Do not return Zod's raw messages: invalid values or undeclared
        // parameter names can themselves contain sensitive caller content.
        for (const name of Object.keys(input)) {
            const isDeclaredSelector = isSelectorName(name) && definition.selectors?.[name] !== undefined;
            if (!isDeclaredSelector && !Object.hasOwn(definition.parameters, name)) {
                throw new CommandCatalogueError("Command received an undeclared parameter.", "UNKNOWN_PARAMETER");
            }
        }
        for (const [name, parameter] of Object.entries(definition.parameters)) {
            if (parameter.type === "string" && !parameter.optional && (!Object.hasOwn(input, name) || typeof input[name] !== "string")) {
                throw new CommandCatalogueError(`Command requires the parameter "${name}".`, "MISSING_PARAMETER");
            }
        }
        throw new CommandCatalogueError("Command parameter violates its declared bounds or contains a NUL byte.", "INVALID_PARAMETER");
    }
    const { workspaces, paths, ...options } = validated.data as Record<string, unknown>;
    const values: CommandInputValues = {
        // A boolean option only switches arguments on, so `false` runs exactly
        // what omitting it runs; dropping it keeps the recorded selection (and
        // a goal check's identity) equal for the same command.
        options: Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined && value !== false)) as Record<
            string,
            string | boolean
        >,
        ...(Array.isArray(workspaces) && { workspaces: workspaces as string[] }),
        ...(Array.isArray(paths) && { paths: paths as string[] })
    };
    if (definition.exactlyOneOf) {
        const supplied = definition.exactlyOneOf.filter((name) => isPresent(values, name));
        if (supplied.length !== 1) {
            throw new CommandCatalogueError(`Command requires exactly one of: ${definition.exactlyOneOf.join(", ")}.`, "INVALID_SELECTION");
        }
    }
    return values;
}

function isPresent(
    values: Pick<ResolvedCommandValues, "options"> & Partial<Pick<ResolvedCommandValues, "workspaces" | "paths">>,
    name: string
): boolean {
    if (isSelectorName(name)) return (values[name]?.length ?? 0) > 0;
    const value = values.options[name];
    return value !== undefined && value !== false;
}

/**
The exact workspace coverage currently enforced by command confinement.
Selectors describe invocation arguments, not a read boundary. Until a
narrower boundary is independently enforced, goal evidence must cover the
entire readable workspace; a persistent cache cannot be projected away.
*/
export function commandInputCoverage(
    definition: Pick<CommandDefinition, "cacheScope" | "generatedOutputs" | "isolatedPaths">,
    selectedPaths: readonly string[] = [],
    toolchain: readonly string[] = []
): CommandInputCoverage | undefined {
    const excluded = [...excludedInputsOf(definition, selectedPaths)];
    return definition.cacheScope === "execution"
        ? {
              version: 1,
              roots: ["."],
              excluded,
              ...(toolchain.length > 0 && { toolchain: [...toolchain] })
          }
        : undefined;
}

/**
Expand an entry's argument template with resolved values. Only this
function turns caller-influenced values into argument elements.
*/
export function expandCommandArguments(definition: Pick<CommandDefinition, "args">, values: ResolvedCommandValues): string[] {
    const expand = (templates: readonly CommandArgumentTemplate[]): string[] =>
        templates.flatMap((template): string[] => {
            if (typeof template === "string") {
                const placeholder = placeholderPattern.exec(template);
                if (!placeholder) return [template];
                const value = values.options[placeholder[1]!];
                if (typeof value !== "string") throw new CommandCatalogueError("Command argument template is incomplete.", "INVALID_COMMAND");
                return [value];
            }
            if ("each" in template) {
                const selected = isSelectorName(template.each) ? values[template.each] : [values.options[template.each]];
                return selected
                    .filter((value): value is string => typeof value === "string")
                    .map((value) => `${template.prefix ?? ""}${value}${template.suffix ?? ""}`);
            }
            const isMatched =
                template.equals === undefined
                    ? template.when.some((name) => isPresent(values, name))
                    : values.options[template.when[0]!] === template.equals;
            return expand(isMatched ? template.args : (template.otherwise ?? []));
        });
    return expand(definition.args);
}

/**
One source for the MCP input schema and option validation. Selector values
are bounded here and resolved against the workspace in `command-invocation.ts`.
*/
export function commandInputSchema(definition: CommandDefinition) {
    const shape: Record<string, z.ZodType> = {};
    for (const [name, parameter] of Object.entries(definition.parameters)) {
        if (parameter.type === "boolean") {
            shape[name] = z.boolean().optional().describe(parameter.description);
            continue;
        }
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
        if (parameter.pattern !== undefined) {
            const regex = new RegExp(parameter.pattern, "u");
            field = field.refine((value) => regex.test(value), {
                message: "A parameter must match its declared pattern"
            });
        }
        if (name === "branch" && definition.executable === "git") {
            field = field.refine(isSafeGitBranchName, {
                message: "The branch must be a valid single Git branch name"
            });
        }
        if (parameter.enum !== undefined) {
            const allowed = new Set(parameter.enum);
            field = field.refine((value) => allowed.has(value), {
                message: "A parameter must be one of the declared values"
            });
        }
        shape[name] = (parameter.optional ? field.optional() : field).describe(parameter.description);
    }
    const { workspaces, paths } = definition.selectors ?? {};
    if (workspaces) {
        shape.workspaces = z
            .array(z.string().min(1).max(214))
            .min(1)
            .max(workspaces.maxItems ?? MAX_SELECTED_WORKSPACES)
            .optional()
            .describe(workspaces.description);
    }
    if (paths) {
        const list = z
            .array(z.string().min(1).max(MAX_SELECTED_PATH_LENGTH))
            .min(1)
            .max(paths.maxItems ?? MAX_SELECTED_PATHS)
            .describe(paths.description);
        shape.paths = (paths.minItems ?? 0) > 0 ? list : list.optional();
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

/**
The largest byte count an observation reports, for the whole pass and for each
input class alike. The probe clamps every reported count to it, so a pass that
read more than it still publishes diagnostics a reader can parse: the failure
it stopped at, the stage it stopped in and the entries it had inspected.
*/
export const OBSERVATION_MAX_REPORTED_BYTES = 16 * 1024 ** 3;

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
    /**
  Count inspected entries by input class, without exposing paths.
  */
    entriesByInputClass: z
        .strictObject({
            source: z.number().int().nonnegative().max(225_000),
            dependencies: z.number().int().nonnegative().max(225_000),
            vcs: z.number().int().nonnegative().max(225_000),
            cache: z.number().int().nonnegative().max(225_000)
        })
        .optional(),
    /**
  The bytes each input class cost to observe, measured the same way the
  entries are: one total per class, never a share of another class's bytes.
  The classes account for the bytes the pass read; a pass that read more than
  `OBSERVATION_MAX_REPORTED_BYTES` reports each class capped at that bound,
  so their sum can exceed the reported total.
  */
    bytesByInputClass: z
        .strictObject({
            source: z.number().int().nonnegative().max(OBSERVATION_MAX_REPORTED_BYTES),
            dependencies: z.number().int().nonnegative().max(OBSERVATION_MAX_REPORTED_BYTES),
            vcs: z.number().int().nonnegative().max(OBSERVATION_MAX_REPORTED_BYTES),
            cache: z.number().int().nonnegative().max(OBSERVATION_MAX_REPORTED_BYTES)
        })
        .optional(),
    bytesProcessed: z.number().int().nonnegative().max(OBSERVATION_MAX_REPORTED_BYTES),
    cacheHits: z.number().int().nonnegative().max(225_000),
    cacheMisses: z.number().int().nonnegative().max(225_000),
    directoryRechecksAvoided: z.number().int().nonnegative().max(225_000).optional(),
    directoryListingsReused: z.number().int().nonnegative().max(225_000).optional(),
    contentIdentityHits: z.number().int().nonnegative().max(225_000).optional(),
    /**
  Observation passes this measurement took. A pass that met a concurrent
  change is repeated a bounded number of times; the last pass decides.
  */
    attempts: z.number().int().min(1).max(OBSERVATION_MAX_ATTEMPTS).optional(),
    /**
  Which kind of input a failed pass stopped at -- never the path itself.
  */
    inputClass: z.enum(commandInputClasses).optional(),
    /**
  Whether the host's own bound on concurrent observations was in force for
  this observation. A host that cannot enforce its bound says so instead of
  reporting a proof it does not have.
  */
    hostBound: z.enum(["enforced", "unavailable"]).optional()
});
export type CommandInputObservationDiagnostics = z.infer<typeof commandInputObservationDiagnosticsSchema>;

const commandSelectionSchema = z.strictObject({
    workspaces: z.array(selectedValueSchema).max(MAX_WORKSPACE_PACKAGES_BOUND).optional(),
    paths: z.array(selectedValueSchema).max(MAX_SELECTED_PATHS).optional(),
    options: z.record(z.string(), selectedOptionSchema).optional()
});

export const commandResultSchema = z.strictObject({
    commandId: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
    status: z.enum([
        // Not a settlement: a hosted ChatGPT call answers with this snapshot
        // when its command outlives the short response budget. The run
        // continues and terminal outcome retrieval uses the native task API.
        "running",
        // Not a terminal command outcome: a repeated hosted submission key
        // answers with this receipt when the original native result is unavailable.
        // Terminal outcome retrieval uses execution_result or native tasks/result.
        "settled",
        "succeeded",
        "failed",
        "cancelled",
        "timed_out",
        "output_limit",
        // The trusted executable could not be started: no process ran, so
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
    /**
  The revision of the inputs this execution actually covered.
  */
    inputRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
    /**
  The inputs `inputRevision` was computed under. A later observation of the
  same coverage is comparable with it; a different coverage is not.
  */
    inputCoverage: commandInputCoverageSchema.optional(),
    inputObservationFailure: commandInputObservationFailureSchema.optional(),
    inputObservationDiagnostics: z.array(commandInputObservationDiagnosticsSchema).max(2).optional(),
    /**
  The normalized scope this execution covered: the selected workspaces
  (including resolved owners and dependents), paths and options. Absent for
  a whole-workspace default run.
  */
    selection: commandSelectionSchema.optional(),
    cleanupVerified: z.boolean().optional(),
    workspaceMayHaveChanged: z.boolean().optional(),
    settledAt: z.iso.datetime().optional(),
    /**
  A repeated submission is still bound to its original execution, but the
  native terminal result passed its retention deadline and is no longer
  available. This receipt is not a new command outcome.
  */
    resultExpired: z.literal(true).optional(),
    /**
  The original submission is still bound to its native task, but no verified
  terminal result is available. This receipt never permits replay.
  */
    uncertain: z.literal(true).optional(),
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
  Catalogued execution deadline in milliseconds when reported on a `running`
  hosted receipt.
  */
    deadlineMs: z.number().int().positive().optional(),
    /**
  The action the broker started after this `host_install` command settled
  successfully (`service_restart`), and whether it could be started. The
  action runs after the result is recorded, outside the command.
  */
    postSettle: z
        .strictObject({
            action: z.enum(commandPostSettleActions),
            status: z.enum(postSettleStatuses)
        })
        .optional()
});
export type CommandResult = z.infer<typeof commandResultSchema>;

/**
The part of a result every Commands tool advertises: what a caller acts on.

Clients show a tool's output schema to the model, once per tool, so the whole
result type was most of what the Commands server listed. Freshness evidence
and observation diagnostics still travel in the result, for the gateway that
reads them with `commandResultSchema`. The schema stays open so a client that
validates results against it accepts those fields.
*/
export const advertisedCommandResultSchema = commandResultSchema
    .pick({
        commandId: true,
        status: true,
        exitCode: true,
        durationMs: true,
        stdout: true,
        stderr: true,
        outputTruncated: true,
        inputFreshness: true,
        cleanupVerified: true,
        workspaceMayHaveChanged: true,
        settledAt: true,
        resultExpired: true,
        uncertain: true,
        executionId: true,
        progress: true,
        deadlineMs: true,
        postSettle: true
    })
    .loose();

/**
Canonical order for independently declared coverage sets. Order in a
catalogue or persisted check is not part of its filesystem coverage.
*/
function canonicalExcludedInputs(inputs: readonly ExcludedInput[]): ExcludedInput[] {
    return [...inputs].sort((left, right) => compareStrings(left.path, right.path) || compareStrings(left.kind, right.kind));
}

/**
The workspace entries a command's input observation leaves out.
*/
/**
The canonical order of one coverage. The order in which a catalogue, a
command or a persisted check listed its roots is not part of the coverage it
describes.
*/
export function canonicalCommandInputCoverage(coverage: CommandInputCoverage): CommandInputCoverage {
    return {
        version: 1,
        roots: [...coverage.roots].sort(compareStrings),
        excluded: canonicalExcludedInputs(coverage.excluded),
        ...(coverage.toolchain && { toolchain: [...new Set(coverage.toolchain)].sort(compareStrings) }),
        ...(coverage.commandAware && {
            commandAware: {
                workspaceSelection: [...new Set(coverage.commandAware.workspaceSelection)].sort(compareStrings),
                externalRoots: [...new Set(coverage.commandAware.externalRoots)].sort(compareStrings),
                dependencyClosure: coverage.commandAware.dependencyClosure,
                toolchainRoots: [...new Set(coverage.commandAware.toolchainRoots)].sort(compareStrings),
                enforcedBoundary: coverage.commandAware.enforcedBoundary
            }
        })
    };
}

/**
What a narrowed coverage omits from a package the command did not select: that
package's source, tests, documentation and output.
*/
export const PACKAGE_OWN_DIRECTORIES: ReadonlySet<string> = new Set([
    "build",
    "dist",
    "docs",
    "examples",
    "fixtures",
    "lib",
    "node_modules",
    "src",
    "test",
    "tests",
    "types",
    "__tests__"
]);

/**
Whether a path lies in what a narrowed coverage omits. Such a coverage lists
an unselected package by its own files, so its manifest appears as a root. A
manifest below an omitted directory may still add a package to the workspace.
*/
function isOmittedPackageContent(roots: readonly string[], affectedPath: string): boolean {
    const manifest = "/package.json";
    if (affectedPath.endsWith(manifest)) return false;
    return roots.some((root) => {
        const packagePrefix = root.endsWith(manifest) ? root.slice(0, 1 - manifest.length) : null;
        if (packagePrefix === null || !affectedPath.startsWith(packagePrefix)) return false;
        const [directory = "", ...rest] = affectedPath.slice(packagePrefix.length).split("/");
        return rest.length > 0 && PACKAGE_OWN_DIRECTORIES.has(directory);
    });
}

/**
Whether a change at one path can reach the inputs a check was measured under.

A path the coverage excludes is the command's own declared output. A narrowed
coverage records the inputs that existed, so a path outside them may still be
a new input: only one inside content the coverage omits cannot reach it. A
check without a comparable coverage cannot prove it is unaffected.
*/
export function canPathReachCoverage(coverage: CommandInputCoverage | undefined, affectedPath: string): boolean {
    if (!coverage) return true;
    const isExcluded = coverage.excluded.some(
        (entry) => entry.path === affectedPath || (entry.kind !== "file" && affectedPath.startsWith(`${entry.path}/`))
    );
    if (isExcluded) return false;
    const isCovered = coverage.roots.some((root) => root === "." || affectedPath === root || affectedPath.startsWith(`${root}/`));
    return isCovered || !isOmittedPackageContent(coverage.roots, affectedPath);
}

/**
The identity of one coverage. Observations of the same coverage share it, so
they can share one observation, and a check is compared only with an
observation of its own coverage.
*/
export function commandInputCoverageKey(coverage: CommandInputCoverage): string {
    return sha256Hex(JSON.stringify(canonicalCommandInputCoverage(coverage)));
}

export function excludedInputsOf(
    definition: Pick<CommandDefinition, "generatedOutputs" | "isolatedPaths">,
    selectedPaths: readonly string[] = []
): readonly ExcludedInput[] {
    return canonicalExcludedInputs([
        ...(definition.generatedOutputs ?? []).filter(({ path: output }) =>
            selectedPaths.every((selected) => selected !== output && !selected.startsWith(`${output}/`))
        ),
        ...(definition.isolatedPaths ?? []).map((isolatedPath) => ({ path: isolatedPath, kind: "isolated" as const }))
    ]);
}

/**
An unchanged observation proves only its measured coverage and revision.
Use this identity for mutation fences, never for command authorization or
reuse of a completed execution.
*/
export function commandInputProofKey(coverage: CommandInputCoverage, revision: string): string {
    return sha256Hex(JSON.stringify([commandInputCoverageKey(coverage), revision]));
}

export function unchangedCommandInputProofKey(result: CommandResult, isCleanupVerified: boolean): string | undefined {
    return isCleanupVerified && result.inputFreshness === "unchanged" && result.inputCoverage && result.inputRevision
        ? commandInputProofKey(result.inputCoverage, result.inputRevision)
        : undefined;
}

export function isWorkspaceChangePossible(result: CommandResult, isReadOnly: boolean, isCleanupVerified = true): boolean {
    if (isReadOnly) return false;
    if (!isCleanupVerified) return true;
    if (result.status === "startup_failure") return false;
    const coverage = result.inputCoverage;
    return (
        unchangedCommandInputProofKey(result, isCleanupVerified) === undefined ||
        coverage?.roots.length !== 1 ||
        coverage.roots[0] !== "." ||
        coverage.excluded.length > 0
    );
}
