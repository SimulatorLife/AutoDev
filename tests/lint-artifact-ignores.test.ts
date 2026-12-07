import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

test("ESLint ignores generated artifacts without hiding browser source", async () => {
    const suffix = String(process.pid);
    // ESLint evaluates ignore rules against normalized paths without requiring
    // those files to exist; do not mutate the repository tree during test runs
    // (which would invalidate Commands input-freshness verification).
    const sources = [
        path.join(repositoryRoot, ".probe", `lint-check-${suffix}`, "ignored.ts"),
        path.join(repositoryRoot, `.scratch-lint-${suffix}`, "ignored.ts"),
        path.join(repositoryRoot, "console", `.next-staging-${suffix}`, "ignored.ts"),
        path.join(repositoryRoot, "runtime", "dist", "browser-types", "ignored.ts"),
        path.join(repositoryRoot, "runtime", "dist", "ignored.ts")
    ];

    const eslint = new ESLint({ cwd: repositoryRoot });
    // Do not create or inspect files in the protected Codex configuration.
    assert.equal(await eslint.isPathIgnored(path.join(repositoryRoot, ".codex", "generated.ts")), true);
    assert.equal(await eslint.isPathIgnored(path.join(repositoryRoot, ".codex")), true);
    for (const source of sources) {
        assert.equal(await eslint.isPathIgnored(source), true, source);
    }
    assert.equal(
        await eslint.isPathIgnored(path.join(repositoryRoot, "runtime", "src", "playtesting", "visual-browser-page.ts")),
        false
    );
});

test("root clean removes browser declarations without removing source or unrelated dist files", (context) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-clean-browser-"));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const generated = path.join(root, "runtime", "dist", "browser-types");
    const declaration = path.join(generated, "visual-browser-page.d.ts");
    const cache = path.join(generated, "tsconfig.browser.tsbuildinfo");
    const unrelated = path.join(root, "runtime", "dist", "unrelated.txt");
    const source = path.join(root, "runtime", "src", "playtesting", "visual-browser-page.ts");
    mkdirSync(generated, { recursive: true });
    mkdirSync(path.dirname(source), { recursive: true });
    for (const file of [declaration, cache, unrelated, source]) {
        writeFileSync(file, "fixture");
    }

    const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8"));
    // Run the actual clean script only inside the fixture, without pruning the
    // operator's shared pnpm store.
    const result = spawnSync("sh", ["-c", 'pnpm() { test "$*" = "store prune"; }\n' + manifest.scripts.clean], {
        cwd: root,
        encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(generated), false);
    assert.equal(existsSync(source), true);
    assert.equal(existsSync(unrelated), true);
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
