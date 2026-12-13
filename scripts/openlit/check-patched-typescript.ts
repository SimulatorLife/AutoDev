import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

const TYPESCRIPT_FILE_PATTERN = /\.(?:[cm]?ts|tsx)$/u;

const worktree = path.resolve(process.argv[2] ?? ".");

// git apply leaves new files untracked and reports deleted tracked files as modified.
const changedPaths = execFileSync("git", ["ls-files", "--modified", "--others", "-z"], {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
}).split("\0");
const files = Array.from(new Set(changedPaths.filter((changedPath) => TYPESCRIPT_FILE_PATTERN.test(changedPath))), (changedPath) =>
    path.join(worktree, changedPath)
).filter((filePath) => lstatSync(filePath, { throwIfNoEntry: false })?.isFile());

if (files.length > 0) {
    const { default: ts } = await import("typescript");
    const program = ts.createProgram(files, {
        jsx: ts.JsxEmit.Preserve,
        target: ts.ScriptTarget.ESNext,
        noLib: true,
        noResolve: true,
        types: []
    });
    const diagnostics = program.getSyntacticDiagnostics();

    for (const diagnostic of diagnostics) {
        const file = diagnostic.file;
        const relativePath = file ? path.relative(worktree, file.fileName) : "TypeScript";
        const position = file && diagnostic.start !== undefined ? file.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
        const location = position ? `${relativePath}:${position.line + 1}:${position.character + 1}` : relativePath;
        process.stderr.write(`${location}: TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}\n`);
    }

    if (diagnostics.length > 0) {
        process.exitCode = 1;
    } else {
        process.stdout.write(`==> Patched TypeScript syntax checked (${files.length} files)\n`);
    }
}
