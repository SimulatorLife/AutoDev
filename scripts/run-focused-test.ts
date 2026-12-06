/**
Focused test runner invoked by approved `pnpm run test:workspace`,
`pnpm run test:file`, and `pnpm run test:file:name` scripts.
Never invokes a shell, always enforces state isolation and skips `[host] ` tests
under confined execution, and validates every argument against the workspace.
*/
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = realpathSync(path.resolve(import.meta.dirname, ".."));
const PRELOAD = path.join(REPO_ROOT, "runtime", "tests", "support", "isolate-autodev-state.ts");
const HOST_SKIP_PATTERN = String.raw`^\[host\] `;
const WORKSPACES = new Set(["root", "core", "data", "runtime", "console"]);
const TEST_FILE_PATTERN = /^(?:(?:core|data|runtime|console)\/)?tests\/[A-Za-z0-9._/-]+\.test\.[cm]?[jt]sx?$/u;

function hasControlCharacter(value: string): boolean {
    for (const character of value) {
        const code = character.codePointAt(0) ?? 0;
        if (code === 0x7f || code < 0x20) return true;
    }
    return false;
}

function assertWithinRoot(target: string): string {
    const resolved = path.resolve(REPO_ROOT, target);
    if (resolved !== REPO_ROOT && !resolved.startsWith(REPO_ROOT + path.sep)) {
        throw new Error("target path escapes repository root");
    }
    if (!existsSync(resolved)) {
        throw new Error(`test file not found: ${target}`);
    }
    const physical = realpathSync(resolved);
    if (physical !== REPO_ROOT && !physical.startsWith(REPO_ROOT + path.sep)) {
        throw new Error("target path resolves outside repository root");
    }
    if (!statSync(physical).isFile()) {
        throw new Error(`target path is not a regular file: ${target}`);
    }
    return physical;
}

function runNodeTest(cwd: string, arguments_: readonly string[]): number {
    const child = spawnSync(process.execPath, ["--import", PRELOAD, "--test", `--test-skip-pattern=${HOST_SKIP_PATTERN}`, ...arguments_], {
        cwd,
        stdio: "inherit",
        shell: false
    });
    if (child.error) {
        throw child.error;
    }
    return child.status ?? 1;
}

function runWorkspaceMode(arguments_: readonly string[]): number {
    const [workspace] = arguments_;
    if (!workspace || arguments_.length !== 1 || !WORKSPACES.has(workspace)) {
        throw new Error("workspace must be one of: root, core, data, runtime, console");
    }
    if (workspace === "root") {
        return runNodeTest(REPO_ROOT, ["tests/*.test.ts", "tests/**/*.test.ts"]);
    }
    return runNodeTest(path.join(REPO_ROOT, workspace), []);
}

function runFileMode(mode: "file" | "file-name", arguments_: readonly string[]): number {
    const expectedArgumentCount = mode === "file" ? 1 : 2;
    if (arguments_.length !== expectedArgumentCount) {
        throw new Error(mode === "file" ? "expected exactly one relative test file path" : "expected relative test file path and test name pattern");
    }
    const [rawFile, rawName] = arguments_;
    if (
        !rawFile ||
        rawFile.startsWith("-") ||
        rawFile.startsWith("/") ||
        rawFile.includes("..") ||
        rawFile.includes("\\") ||
        !TEST_FILE_PATTERN.test(rawFile)
    ) {
        throw new Error("path must be a workspace-relative test file under tests/");
    }
    const physicalFile = assertWithinRoot(rawFile);
    const relativeToRoot = path.relative(REPO_ROOT, physicalFile);
    const firstSegment = relativeToRoot.split(path.sep)[0] ?? "";
    const packageDirectory = ["core", "data", "runtime", "console"].includes(firstSegment) ? path.join(REPO_ROOT, firstSegment) : REPO_ROOT;
    const testArgument = path.relative(packageDirectory, physicalFile);
    const nodeArguments: string[] = [];
    if (mode === "file-name") {
        if (!rawName || rawName.length > 200 || rawName.startsWith("-") || hasControlCharacter(rawName)) {
            throw new Error("name pattern must be a non-empty non-option string (max 200 chars)");
        }
        nodeArguments.push(`--test-name-pattern=${rawName}`);
    }
    nodeArguments.push(testArgument);
    return runNodeTest(packageDirectory, nodeArguments);
}

function main(): number {
    const [mode, ...rest] = process.argv.slice(2);
    const arguments_ = rest[0] === "--" ? rest.slice(1) : rest;
    switch (mode) {
        case "workspace": {
            return runWorkspaceMode(arguments_);
        }
        case "file":
        case "file-name": {
            return runFileMode(mode, arguments_);
        }
        default: {
            throw new Error("mode must be one of: workspace, file, file-name");
        }
    }
}

try {
    process.exitCode = main();
} catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`focused-test: ${message}\n`);
    process.exitCode = 2;
}
