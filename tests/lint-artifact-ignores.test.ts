import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

test("ESLint ignores generated probe, scratch, and staged Next artifacts", async () => {
    const suffix = String(process.pid);
    const directories = [
        path.join(repositoryRoot, ".probe", `lint-check-${suffix}`),
        path.join(repositoryRoot, `.scratch-lint-${suffix}`),
        path.join(repositoryRoot, "console", `.next-staging-${suffix}`)
    ];
    const sources = directories.map((directory) => {
        mkdirSync(directory, { recursive: true });
        const source = path.join(directory, "ignored.ts");
        writeFileSync(source, "console.log('generated artifact');\n");
        return source;
    });

    try {
        const eslint = new ESLint({ cwd: repositoryRoot });
        // Do not create or inspect files in the protected Codex configuration.
        assert.equal(await eslint.isPathIgnored(path.join(repositoryRoot, ".codex", "generated.ts")), true);
        assert.equal(await eslint.isPathIgnored(path.join(repositoryRoot, ".codex")), true);
        for (const source of sources) {
            assert.equal(await eslint.isPathIgnored(source), true, source);
        }
    } finally {
        for (const directory of directories) {
            rmSync(directory, { recursive: true, force: true });
        }
    }
});

test("ESLint enforces the renamed Unicorn naming rule", async () => {
    const eslint = new ESLint({ cwd: repositoryRoot });
    const [result] = await eslint.lintText("export const env = {};\n", {
        filePath: "runtime/src/shared/lint-naming-probe.ts"
    });
    assert.ok(result);
    assert.equal(
        result.messages.some((message) => message.ruleId === "unicorn/name-replacements"),
        true
    );
});

test("ESLint accepts Next dynamic routes but still checks filenames", async () => {
    const eslint = new ESLint({ cwd: repositoryRoot });
    const prefix = "console/app/api/playtesting/runs/[batchId]";
    const results = await Promise.all([
        eslint.lintText("export const value = 1;\n", {
            filePath: `${prefix}/route.ts`
        }),
        eslint.lintText("export const value = 1;\n", {
            filePath: `${prefix}/invalidFile.ts`
        })
    ]);
    const [valid, invalid] = results;
    assert.equal(
        valid[0]?.messages.some((message) => message.ruleId === "unicorn/filename-case"),
        false
    );
    assert.equal(
        invalid[0]?.messages.some((message) => message.ruleId === "unicorn/filename-case"),
        true
    );
});

test("Console features can use shared routes but not server data access", async () => {
    const eslint = new ESLint({ cwd: repositoryRoot });
    const filePath = "console/src/features/agents/AgentProviderSummary.ts";
    const sources = [
        'import { providerPath } from "../../lib/provider-paths.ts";\nexport { providerPath };\n',
        'import { readControlApiConfig } from "../../lib/server/control-api.ts";\nexport { readControlApiConfig };\n'
    ];
    const [allowed, forbidden] = await Promise.all(sources.map((source) => eslint.lintText(source, { filePath })));
    const boundaryRule = "boundaries/dependencies";
    assert.equal(
        allowed?.[0]?.messages.some((message) => message.ruleId === boundaryRule),
        false
    );
    assert.equal(
        forbidden?.[0]?.messages.some((message) => message.ruleId === boundaryRule),
        true
    );
});

test("ESLint accepts browser globals but rejects captured values in Playwright callbacks", async () => {
    const eslint = new ESLint({ cwd: repositoryRoot });
    const [result] = await eslint.lintText('const captured = "outside";\npage.evaluate(() => document.title + captured);\n', {
        filePath: "console/e2e/lint-browser-probe.spec.ts"
    });
    assert.ok(result);
    const isolationErrors = result.messages.filter((message) => message.ruleId === "unicorn/isolated-functions");
    assert.equal(isolationErrors.length, 1);
    assert.match(isolationErrors[0]?.message ?? "", /captured/u);
});
