import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

function validate(mode: "workflow" | "shell", ...files: string[]) {
    const result = spawnSync(process.execPath, [path.join(root, "scripts", "validate-static.mjs"), mode, ...files], {
        cwd: root,
        encoding: "utf8",
        // Neither global linters nor shell shims can participate.
        env: { ...process.env, PATH: path.dirname(process.execPath), NO_COLOR: "1" }
    });
    assert.ifError(result.error);
    return { status: result.status, diagnostics: result.stdout + result.stderr };
}

test("workspace-owned linters validate the repository without global binaries", () => {
    for (const mode of ["workflow", "shell"] as const) {
        const result = validate(mode);
        assert.equal(result.status, 0, result.diagnostics);
    }
});

test("workspace-owned shell validation preserves warning, syntax and directive semantics", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev static validation "));
    try {
        const shell = path.join(directory, "check.sh");
        writeFileSync(shell, '#!/usr/bin/env bash\necho "$undeclared"\n');
        const warning = validate("shell", shell);
        assert.equal(warning.status, 1, warning.diagnostics);
        assert.match(warning.diagnostics, /SC2154/u);

        writeFileSync(shell, '#!/usr/bin/env bash\n# shellcheck disable=SC2154\necho "$undeclared"\n');
        const suppressed = validate("shell", shell);
        assert.equal(suppressed.status, 0, suppressed.diagnostics);

        writeFileSync(shell, "#!/usr/bin/env bash\nif true; then\n    echo test\n");
        const syntax = validate("shell", shell);
        assert.notEqual(syntax.status, 0, syntax.diagnostics);
        assert.match(syntax.diagnostics, /SC1073/u);

        writeFileSync(shell, "#!/usr/bin/env bash\r\necho hello\r\n");
        const crlf = validate("shell", shell);
        assert.notEqual(crlf.status, 0, crlf.diagnostics);
        assert.match(crlf.diagnostics, /SC1017/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("workflow validation catches schema, expression and embedded shell diagnostics", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev workflow validation "));
    try {
        const workflow = path.join(directory, "workflow.yml");
        const prefix = "name: Fixture\non: push\npermissions: {}\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n";
        writeFileSync(workflow, prefix + "      - shell: bash\n        run: echo $value\n");
        const embedded = validate("workflow", workflow);
        assert.equal(embedded.status, 1, embedded.diagnostics);
        assert.match(embedded.diagnostics, /SC2086/u);

        writeFileSync(workflow, prefix + "      - if: ${{ unknownContext.value }}\n        run: echo hello\n");
        const expression = validate("workflow", workflow);
        assert.equal(expression.status, 1, expression.diagnostics);
        assert.match(expression.diagnostics, /unknownContext/iu);

        writeFileSync(workflow, prefix + "      - unexpected-key: true\n        run: echo hello\n");
        const schema = validate("workflow", workflow);
        assert.equal(schema.status, 1, schema.diagnostics);
        assert.match(schema.diagnostics, /unexpected-key/u);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
