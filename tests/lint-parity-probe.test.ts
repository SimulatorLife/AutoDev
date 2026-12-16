import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();

function shellScripts(directory: string): string[] {
    return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
        const relative = path.join(directory, entry.name);
        if (entry.isDirectory()) return shellScripts(relative);
        return entry.isFile() && entry.name.endsWith(".sh") ? [relative] : [];
    }).sort();
}

function run(command: string, args: string[]) {
    const result = spawnSync(command, args, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
        shell: false
    });
    return { status: result.status, error: result.error?.message, stdout: result.stdout, stderr: result.stderr };
}

test("collect baseline linter outputs", () => {
    const scripts = shellScripts("scripts");
    const actionlintVersion = run("actionlint", ["-version"]);
    const shellcheckVersion = run("shellcheck", ["--version"]);
    const workflows = run("actionlint", []);
    const shell = run("shellcheck", ["--severity=warning", ...scripts]);
    process.stdout.write(JSON.stringify({ scripts, actionlintVersion, shellcheckVersion, workflows, shell }) + "\n");
    assert.equal(actionlintVersion.status, 0, actionlintVersion.error ?? actionlintVersion.stderr);
    assert.equal(shellcheckVersion.status, 0, shellcheckVersion.error ?? shellcheckVersion.stderr);
});
