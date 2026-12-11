import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const worktree = resolve(process.argv[2] ?? ".");

// git apply leaves new files untracked and reports deleted tracked files as modified.
const changedPaths = execFileSync("git", ["ls-files", "--modified", "--others", "-z"], {
    cwd: worktree,
    encoding: "utf8"
}).split("\0");
const files = [...new Set(changedPaths.filter((path) => /\.(?:[cm]?ts|tsx)$/u.test(path)))]
    .map((path) => join(worktree, path))
    .filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile());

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
        const path = file ? relative(worktree, file.fileName) : "TypeScript";
        const position = file && diagnostic.start !== undefined ? file.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
        const location = position ? `${path}:${position.line + 1}:${position.character + 1}` : path;
        console.error(`${location}: TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
    }

    if (diagnostics.length > 0) {
        process.exitCode = 1;
    } else {
        console.log(`==> Patched TypeScript syntax checked (${files.length} files)`);
    }
}
