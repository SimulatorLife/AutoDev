/**
The project's one runner for whole-project and scoped checks.

The approved Commands catalogue invokes `pnpm run check:scoped -- <check>`
with the selectors it has already normalized and confined to the workspace:
`--workspace=<package directory>` (`.` for the root package),
`--path=<workspace-relative file or directory>` and check options. The
`lint`, `lint:fix`, `format` and `format:check` package scripts run through
here too, so a scoped and an unscoped run share one set of tool flags.

Checks:

- `test`: runs `node --test` with the shared state-isolation preload and the
  `[host] ` skip pattern. A workspace runs its whole suite; a path runs the
  test files it names or contains; `--name=` filters test names.
- `typecheck`, `build`: run each selected package's own script (the root
  package's `<check>:root` script when it declares one).
- `lint`, `lint:fix`, `format`, `format:check`: run ESLint or Prettier over
  the selected package directories and paths, or the whole project.
- `knip`: runs Knip for the selected workspaces, optionally `--production`.
- `duplicates`: runs jscpd over the selected paths, optionally `--similarity`.

Never invokes a shell. Every value is re-validated here as a second line of
defense: the runner refuses anything that is not a safe path inside the
repository or an option it declares.
*/
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

const REPO_ROOT = realpathSync(path.resolve(import.meta.dirname, ".."));
const PRELOAD = path.join(REPO_ROOT, "runtime", "tests", "support", "isolate-autodev-state.ts");
const HOST_SKIP_PATTERN = String.raw`^\[host\] `;
const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]sx?$/u;
const ROOT_TEST_DIRECTORY = "tests";
const TYPESCRIPT_FILE_PATTERN = /\.tsx?$/u;

/**
The project's formatting scope: each root and the files it formats. A scoped
format run covers only the part of a selection inside this scope.
*/
const FORMAT_SCOPE: ReadonlyArray<{ readonly root: string; readonly files: string; readonly pattern: RegExp }> = [
    ...["tests", "core", "data", "console", "runtime"].map((root) => ({ root, files: "**/*.{ts,tsx}", pattern: TYPESCRIPT_FILE_PATTERN })),
    { root: ".rulesync", files: "**/*.ts", pattern: /\.ts$/u },
    { root: "scripts", files: "**/*.{js,mjs,cjs,ts}", pattern: /\.(?:[cm]?js|ts)$/u }
];
const ROOT_FORMAT_FILES = "*.{js,ts}";
const ROOT_FORMAT_PATTERN = /^[^/]+\.[jt]s$/u;
const WORKSPACE_LINE_PATTERN = /^packages:\s*$/u;
const WORKSPACE_ENTRY_PATTERN = /^\s+-\s+(\S+)\s*$/u;
const NODE_SCRIPT_PATTERN = /\.[cm]?js$/u;
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const TOOL_FLAGS = {
    lint: ["--cache", "--max-warnings=0", "--report-unused-disable-directives"],
    "lint:fix": ["--cache", "--fix", "--max-warnings=0"],
    format: ["--cache", "--write", "--ignore-path", ".gitignore"],
    "format:check": ["--cache", "--check", "--ignore-path", ".gitignore"]
} as const;
const CHECKS = new Set(["test", "typecheck", "build", "lint", "lint:fix", "format", "format:check", "knip", "duplicates"]);

class UsageError extends Error {}

interface Selection {
    readonly check: string;
    readonly workspaces: readonly string[];
    readonly paths: readonly string[];
    readonly name: string | undefined;
    readonly flags: ReadonlySet<string>;
}

function hasControlCharacter(value: string): boolean {
    for (const character of value) {
        const code = character.codePointAt(0) ?? 0;
        if (code === 0x7f || code < 0x20) return true;
    }
    return false;
}

/**
The same lexical rule as the Commands catalogue: a name that starts with `-`
is a file, not an option, because every tool here receives selected paths
after `--` or anchored with `./`.
*/
function assertSafeRelativePath(value: string, isRootAllowed: boolean): string {
    if (isRootAllowed && value === ".") return value;
    const segments = value.split("/");
    if (
        value.length === 0 ||
        value.startsWith("/") ||
        value.includes("\\") ||
        hasControlCharacter(value) ||
        segments.some((segment) => ["", ".", ".."].includes(segment))
    ) {
        throw new UsageError("selectors must be safe repository-relative paths");
    }
    const physical = realpathSync(path.join(REPO_ROOT, value));
    if (physical !== REPO_ROOT && !physical.startsWith(REPO_ROOT + path.sep)) {
        throw new UsageError("a selector resolves outside the repository");
    }
    return value;
}

/**
The workspace's package directories, from `pnpm-workspace.yaml`'s literal
`packages` list.
*/
function packageDirectories(): string[] {
    const text = readFileSync(path.join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
    const directories: string[] = [];
    let isInPackages = false;
    for (const line of text.split("\n")) {
        if (WORKSPACE_LINE_PATTERN.test(line)) {
            isInPackages = true;
            continue;
        }
        if (!isInPackages) continue;
        const entry = WORKSPACE_ENTRY_PATTERN.exec(line);
        if (entry) directories.push(entry[1]!);
        else if (line.trim() !== "" && !line.startsWith(" ")) break;
    }
    return directories;
}

function owningPackage(relativePath: string, packages: readonly string[]): string {
    return packages.find((directory) => relativePath === directory || relativePath.startsWith(`${directory}/`)) ?? ".";
}

function parseArguments(raw: readonly string[]): Selection {
    const arguments_ = raw[0] === "--" ? raw.slice(1) : raw;
    const [check, ...rest] = arguments_;
    if (!check || !CHECKS.has(check)) throw new UsageError(`check must be one of: ${[...CHECKS].join(", ")}`);
    const workspaces: string[] = [];
    const paths: string[] = [];
    const flags = new Set<string>();
    let name: string | undefined;
    for (const argument of rest) {
        if (argument.startsWith("--workspace=")) workspaces.push(assertSafeRelativePath(argument.slice("--workspace=".length), true));
        else if (argument.startsWith("--path=")) paths.push(assertSafeRelativePath(argument.slice("--path=".length), false));
        else if (check === "test" && argument.startsWith("--name=")) {
            name = argument.slice("--name=".length);
            if (name.length === 0 || name.length > 200 || name.startsWith("-") || hasControlCharacter(name)) {
                throw new UsageError("name pattern must be a non-empty non-option string (max 200 chars)");
            }
        } else if ((check === "knip" && argument === "--production") || (check === "duplicates" && argument === "--similarity")) {
            flags.add(argument);
        } else throw new UsageError(`unsupported argument for ${check}`);
    }
    return { check, workspaces, paths, name, flags };
}

function run(command: string, arguments_: readonly string[], cwd = REPO_ROOT): number {
    const result = runCommandSync(command, arguments_, {
        cwd,
        stdio: "inherit",
        // The tools below are shell shims that resolve `node` from PATH, so the
        // directory of the Node binary running this runner goes first.
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}` }
    });
    if (result.status !== null) return result.status;
    if (result.failure === "signal") return 1;
    throw result.error ?? new Error(`${command} did not exit`);
}

/**
The tool this repository pins.

A check runs the version the repository declares rather than whichever copy
the caller's PATH happens to carry, and it runs whether the runner was
started by the package manager or directly. The package manager only puts
`node_modules/.bin` on PATH for the scripts it starts, so a runner started
by hand would otherwise run a globally installed copy of the tool -- or find
no copy at all and fail with ENOENT.
*/
function repositoryTool(name: string): string {
    const local = path.join(REPO_ROOT, "node_modules", ".bin", name);
    return existsSync(local) ? local : name;
}

/**
Run a package script through the package manager that started this runner.
*/
function runPackageScript(directory: string, script: string): number {
    const packageManager = process.env.npm_execpath;
    if (!packageManager) throw new UsageError("run through `pnpm run check:scoped` so the package manager is known");
    const isScript = NODE_SCRIPT_PATTERN.test(packageManager);
    process.stdout.write(`scoped-check: ${directory} ${script}\n`);
    return isScript
        ? run(process.execPath, [packageManager, "run", script], path.join(REPO_ROOT, directory))
        : run(packageManager, ["run", script], path.join(REPO_ROOT, directory));
}

function packageScripts(directory: string): Record<string, unknown> {
    const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, directory, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    return manifest.scripts ?? {};
}

function runPackageChecks(check: "typecheck" | "build", workspaces: readonly string[]): number {
    let status = 0;
    for (const directory of workspaces) {
        const scripts = packageScripts(directory);
        const script = directory === "." && typeof scripts[`${check}:root`] === "string" ? `${check}:root` : check;
        if (typeof scripts[script] !== "string") {
            process.stderr.write(`scoped-check: package ${directory} declares no ${check} script\n`);
            status = Math.max(status, 2);
            continue;
        }
        status = Math.max(status, runPackageScript(directory, script));
    }
    return status;
}

function testFilesUnder(relativeDirectory: string): string[] {
    const found: string[] = [];
    const visit = (directory: string): void => {
        const entries = readdirSync(path.join(REPO_ROOT, directory), { withFileTypes: true });
        for (const entry of entries) {
            const child = `${directory}/${entry.name}`;
            if (entry.isDirectory() && entry.name !== "node_modules") visit(child);
            else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) found.push(child);
        }
    };
    visit(relativeDirectory);
    return found.sort(compareText);
}

function runNodeTests(packageDirectory: string, files: readonly string[] | null, name: string | undefined): number {
    const cwd = path.join(REPO_ROOT, packageDirectory);
    const arguments_ = ["--import", PRELOAD, "--test", `--test-skip-pattern=${HOST_SKIP_PATTERN}`];
    if (name !== undefined) arguments_.push(`--test-name-pattern=${name}`);
    // Anchored with `./` so a file whose name starts with `-` is never read as a Node option.
    if (files) arguments_.push(...files.map((file) => `./${path.relative(cwd, path.join(REPO_ROOT, file))}`));
    process.stdout.write(`scoped-check: test ${packageDirectory} (${files ? `${files.length} files` : "all"})\n`);
    return run(process.execPath, arguments_, cwd);
}

function runTests({ workspaces, paths, name }: Selection, packages: readonly string[]): number {
    const whole = new Set(workspaces.length > 0 || paths.length > 0 ? workspaces : [".", ...packages]);
    const files = new Map<string, Set<string>>();
    for (const selected of paths) {
        const owner = owningPackage(selected, packages);
        if (whole.has(owner)) continue;
        const entry = lstatSync(path.join(REPO_ROOT, selected));
        const selectedFiles = entry.isDirectory() ? testFilesUnder(selected) : [selected];
        if (selectedFiles.length === 0 || selectedFiles.some((file) => !TEST_FILE_PATTERN.test(file))) {
            throw new UsageError("each selected path must be a test file or a directory containing test files");
        }
        const set = files.get(owner) ?? new Set<string>();
        for (const file of selectedFiles) set.add(file);
        files.set(owner, set);
    }
    let status = 0;
    const wholeDirectories = [...whole].sort(compareText);
    for (const directory of wholeDirectories) {
        const rootFiles = directory === "." ? testFilesUnder(ROOT_TEST_DIRECTORY) : null;
        status = Math.max(status, runNodeTests(directory, rootFiles, name));
    }
    const selectedDirectories = files.keys().toArray().sort(compareText);
    for (const directory of selectedDirectories) {
        status = Math.max(status, runNodeTests(directory, [...(files.get(directory) ?? [])].sort(compareText), name));
    }
    return status;
}

function lintTargets({ workspaces, paths }: Selection): string[] {
    const targets = [...workspaces, ...paths];
    return targets.length > 0 ? targets : ["."];
}

/**
The Prettier targets covering a selection's part of the formatting scope.
A selection wholly outside the scope is refused rather than formatted.
*/
function formatTargets({ workspaces, paths }: Selection): string[] {
    const wholeScope = [...FORMAT_SCOPE.map(({ root, files }) => `${root}/${files}`), ROOT_FORMAT_FILES];
    const selected = [...workspaces, ...paths];
    if (selected.length === 0 || selected.includes(".")) return wholeScope;
    return selected.map((target) => {
        const isDirectory = lstatSync(path.join(REPO_ROOT, target)).isDirectory();
        const scope = FORMAT_SCOPE.find(({ root }) => target === root || target.startsWith(`${root}/`));
        if (scope && isDirectory) return `${target}/${scope.files}`;
        if ((scope && scope.pattern.test(target)) || (!isDirectory && ROOT_FORMAT_PATTERN.test(target))) return target;
        throw new UsageError("a selected path is outside the project's formatting scope");
    });
}

function main(): number {
    const selection = parseArguments(process.argv.slice(2));
    const packages = packageDirectories();
    for (const workspace of selection.workspaces) {
        if (workspace !== "." && !packages.includes(workspace)) throw new UsageError("a workspace selector names no package of this repository");
    }
    switch (selection.check) {
        case "test": {
            return runTests(selection, packages);
        }
        case "typecheck":
        case "build": {
            if (selection.workspaces.length === 0) throw new UsageError(`${selection.check} requires --workspace selectors`);
            return runPackageChecks(selection.check, selection.workspaces);
        }
        case "lint":
        case "lint:fix": {
            const isScoped = selection.workspaces.length > 0 || selection.paths.length > 0;
            return run(repositoryTool("eslint"), [
                ...TOOL_FLAGS[selection.check],
                ...(isScoped ? ["--no-warn-ignored"] : []),
                "--",
                ...lintTargets(selection)
            ]);
        }
        case "format":
        case "format:check": {
            return run(repositoryTool("prettier"), [...TOOL_FLAGS[selection.check], "--", ...formatTargets(selection)]);
        }
        case "knip": {
            const config = selection.flags.has("--production") ? ["--config", "knip.production.ts"] : [];
            return run(repositoryTool("knip"), [
                ...selection.flags,
                ...config,
                ...selection.workspaces.flatMap((workspace) => ["--workspace", workspace])
            ]);
        }
        default: {
            return run(repositoryTool("jscpd"), [...selection.flags, ...(selection.paths.length > 0 ? ["--", ...selection.paths] : [])]);
        }
    }
}

try {
    process.exitCode = main();
} catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`scoped-check: ${message}\n`);
    process.exitCode = 2;
}
