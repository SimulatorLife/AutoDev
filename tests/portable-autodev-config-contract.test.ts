// Phase 1 portable-source contract test.
//
// Reads tests/fixtures/contracts/portable-autodev-config-contract.json and
// asserts every invariant against the live
// config/config.autodev.toml portable source. The TOML is parsed by
// the maintained parser shared with the TypeScript composer.
//
// Schema tag for this contract: autodev-portable-autodev-config-v1.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import { parse } from "smol-toml";

const FIXTURE_PATH = fileURLToPath(new URL("fixtures/contracts/portable-autodev-config-contract.json", import.meta.url));
const PORTABLE_PATH = fileURLToPath(new URL("../config/config.autodev.toml", import.meta.url));

const EXPECTED_SCHEMA = "autodev-portable-autodev-config-v1";
const EXPECTED_SECTIONS = Object.freeze(["otel", "analytics", "features", "agents", "skills", "shell_environment_policy", "plugins"]);
const EXPECTED_SKILLS = Object.freeze([
    "lsp-mcp-server",
    "ccc",
    "orchestration",
    "autodev-router-mcp",
    "architecture-documentation",
    "code-simplification",
    "diagnosing-bugs",
    "doubt-driven-development",
    "game-playtesting",
    "impeccable",
    "improve-codebase-architecture",
    "playtest-analysis",
    "remove-legacy-shims",
    "resolve-merge-conflicts",
    "retrieving-developer-knowledge",
    "source-driven-development",
    "writing-agent-skills",
    "imagegen",
    "plugin-creator",
    "skill-creator",
    "skill-installer",
    // Plugin skills Codex Desktop lists even while their plugin is disabled.
    "google-drive:google-docs",
    "google-drive:google-drive",
    "google-drive:google-drive-comments",
    "google-drive:google-sheets",
    "google-drive:google-slides",
    "openai-developers:agents",
    "openai-developers:devday-guide",
    "openai-developers:openai-api-migration",
    "openai-developers:openai-api-troubleshooting",
    "openai-developers:openai-computer-use",
    "openai-developers:openai-platform-api-key",
    "openai-developers:setup",
    "sites:sites",
    "sites:sites-remix",
    "visualize:visualize",
    "work-pets:create-pet",
    "work-pets:pets",
    "work-pets:update-pet",
    "cloud-environment:cloud-desktop",
    "cloud-environment:cloud-environment-runtime"
]);

type PortableFixture = {
    schema: string;
    source: string;
    description: string;
    portableScalars: string[];
    scalars: Record<string, unknown>;
    requiredSections: string[];
    sectionShapes: Record<string, unknown>;
    skillsConfigNamesRequired: string[];
};

function loadPortable(): Record<string, unknown> {
    return structuredClone(parse(readFileSync(PORTABLE_PATH, "utf8"))) as unknown as Record<string, unknown>;
}

async function readFixture(): Promise<PortableFixture> {
    return JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as PortableFixture;
}

test("schema tag pin and source path", async () => {
    const fixture = await readFixture();
    assert.equal(fixture.schema, EXPECTED_SCHEMA);
    assert.equal(fixture.source, "config/config.autodev.toml");
    assert.equal(typeof fixture.description, "string");
    assert.ok(fixture.description.length > 0, "fixture description must be non-empty");
});

test("portable scalars are byte-for-byte pinned", async () => {
    const fixture = await readFixture();
    const portable = loadPortable();

    assert.deepEqual([...fixture.portableScalars].sort(compareStrings), Object.keys(fixture.scalars).sort(compareStrings));

    for (const [key, expected] of Object.entries(fixture.scalars)) {
        assert.ok(Object.hasOwn(portable, key), `portable source missing scalar: ${key}`);
        assert.deepEqual(portable[key], expected, `scalar ${key} drifted from the contract fixture`);
    }

    // The fixture must not silently gain scalars that the portable source does
    // not declare: drift must surface on the source side instead.
    const fixtureScalars = new Set(Object.keys(fixture.scalars));
    for (const [key, value] of Object.entries(portable)) {
        const isScalar = value === null || (typeof value !== "object" && !Array.isArray(value));
        if (!isScalar) continue;
        assert.ok(fixtureScalars.has(key), `portable source declared a new scalar ${key} that is not pinned by the contract fixture`);
    }
});

test("portable Codex subprocess policy filters credential-bearing environment names", async () => {
    const fixture = await readFixture();
    const policy = fixture.sectionShapes.shell_environment_policy as {
        readonly ignore_default_excludes?: boolean;
        readonly filters?: Record<string, unknown>;
    };
    assert.equal(policy.ignore_default_excludes, false);
    assert.equal(policy.filters?.["*PASSWORD*"], "exclude");
});

test("required sections are present and shaped", async () => {
    const fixture = await readFixture();
    const portable = loadPortable();

    assert.deepEqual(fixture.requiredSections, EXPECTED_SECTIONS);
    assert.deepEqual([...fixture.requiredSections].sort(compareStrings), [...EXPECTED_SECTIONS].sort(compareStrings));

    for (const section of EXPECTED_SECTIONS) {
        assert.ok(Object.hasOwn(portable, section), `portable source missing required section: ${section}`);
        assert.deepEqual(portable[section], fixture.sectionShapes[section], `section ${section} drifted from the contract fixture`);
    }

    // Every top-level section except hooks is pinned by the contract; any new
    // section on the source must either be added to the fixture or surface
    // here as drift.
    const sourceTopLevelSections = new Set(EXPECTED_SECTIONS);
    for (const [key, value] of Object.entries(portable)) {
        // hooks is a container of named entries tested separately.
        if (key === "hooks" || !value || typeof value !== "object" || Array.isArray(value)) continue;
        assert.ok(sourceTopLevelSections.has(key), `portable source declared a new top-level section ${key} not pinned by the contract fixture`);
    }
});

test("Codex runs on its own provider and models, with no native child agents", () => {
    const portable = loadPortable();
    // The Router's `/v1/responses` path is retired: a model alias, provider
    // or base URL here would send every Codex turn to an endpoint that no
    // longer exists. Delegation runs only through the xacpx MCP, so Codex's
    // native child agents stay off.
    for (const key of ["model", "model_provider", "model_providers", "openai_base_url", "model_catalog_json"])
        assert.ok(!Object.hasOwn(portable, key), `portable source declares ${key}`);
    const agents = portable.agents as Record<string, unknown>;
    assert.deepEqual(agents, { enabled: false }, "Codex-native child agents must stay disabled");
    const features = portable.features as Record<string, unknown>;
    assert.equal(features.multi_agent, false);
    assert.equal(features.multi_agent_v2, false);
});

test("the bundled OpenAI marketplace is disabled apart from the Codex App tools plugin", () => {
    const portable = loadPortable();
    const plugins = portable.plugins as Record<string, { enabled?: unknown }> | undefined;
    assert.ok(plugins, "portable source must declare a plugins table");
    const bundled = Object.entries(plugins).filter(([name]) => name.endsWith("@openai-bundled"));
    assert.ok(bundled.length > 0, "no bundled plugins are declared");
    for (const [name, entry] of bundled) {
        if (name === "codex-app-tools@openai-bundled") {
            assert.equal(entry.enabled, true);
            continue;
        }
        assert.equal(entry.enabled, false, `${name} must be disabled: bundled plugins carry native Codex tools`);
    }
});

test("hook declarations stay in Rulesync, not the portable Codex source", async () => {
    const portable = loadPortable();
    assert.equal(Object.hasOwn(portable, "hooks"), false);
    const hooksPath = fileURLToPath(new URL("../.rulesync/hooks.jsonc", import.meta.url));
    const hooksSource = readFileSync(hooksPath, "utf8");
    assert.equal(hooksSource.includes('"hooks"'), true);
});

test("MCP servers stay out of the portable source and skills.config.name is pinned", async () => {
    const fixture = await readFixture();
    const portable = loadPortable();

    assert.deepEqual(fixture.skillsConfigNamesRequired, [...EXPECTED_SKILLS].sort(compareStrings));

    // `.rulesync/mcp.jsonc` is the only MCP source; the installer composes its
    // Codex projection into the user config.
    assert.ok(!Object.hasOwn(portable, "mcp_servers"), "portable source must not declare mcp_servers");

    const skills = portable.skills as Record<string, unknown> | undefined;
    const skillsConfig = skills?.config ?? [];
    assert.ok(Array.isArray(skillsConfig), "skills.config must be an array of tables");
    const names = skillsConfig.filter((entry) => entry && typeof entry === "object").map((entry) => entry.name);
    for (const name of EXPECTED_SKILLS) {
        assert.ok(names.includes(name), `skills.config missing entry: ${name}`);
    }
    assert.deepEqual(
        names.slice().sort(compareStrings),
        [...EXPECTED_SKILLS].sort(compareStrings),
        "skills.config.name set drifted from the contract fixture"
    );
});
