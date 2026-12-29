import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { extractHookToolCall } from "../src/hooks/hook-payload.ts";
import { skillReadEventId } from "../src/hooks/skill-read-telemetry.ts";
import { filesystemMcpBareToolName, identifyFilesystemSkillReads, identifySkillRead, resolveSkillRoots } from "../src/shared/skill-reads.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKILL_ROOT = path.join(REPO_ROOT, ".rulesync", "skills");
const CANONICAL_SKILL = path.join(SKILL_ROOT, "orchestration", "SKILL.md");
const NON_SKILL = path.join(REPO_ROOT, "AGENTS.md");
const EXPECTED_SKILL = { skill: "orchestration", root: SKILL_ROOT };
const roots = [SKILL_ROOT];

test("native hook aliases preserve the observed tool name and only translate known tools", () => {
    const environment = { AUTODEV_PROVIDER: "mcode" };
    assert.deepEqual(extractHookToolCall({ tool_name: "read", tool_input: {} }, environment), {
        rawToolName: "read",
        toolName: "read_file",
        toolInput: {}
    });
    for (const name of ["constructor", "__proto__", "unknown"]) {
        assert.equal(extractHookToolCall({ tool_name: name }, environment)?.toolName, name);
    }
    assert.equal(extractHookToolCall({ tool_name: "read" }, {})?.toolName, "read");
});

test("skill read identities are bounded, retry-stable, and scoped to observed turns or calls", () => {
    const session = "session".repeat(100);
    const id = skillReadEventId(session, "turn-1", "call-1", "example", "/skills");
    assert.match(id ?? "", /^read:[a-f0-9]{64}$/u);
    assert.equal(skillReadEventId(session, "turn-1", "call-2", "example", "/skills"), id);
    assert.notEqual(skillReadEventId(session, "turn-2", "call-1", "example", "/skills"), id);
    assert.notEqual(skillReadEventId("another", "turn-1", "call-1", "example", "/skills"), id);
    assert.notEqual(skillReadEventId(session, null, "call-1", "example", "/skills"), skillReadEventId(session, null, "call-2", "example", "/skills"));
    assert.equal(skillReadEventId(session, null, null, "example", "/skills"), null);
});

test("resolveSkillRoots includes the repository's installed skill sources", () => {
    assert.ok(resolveSkillRoots(REPO_ROOT).includes(SKILL_ROOT));
});

test("identifySkillRead resolves quoted and relative file paths", () => {
    const relative = path.relative(REPO_ROOT, CANONICAL_SKILL);
    assert.deepEqual(
        identifySkillRead(
            "read_file",
            { path: `"${relative}"` },
            {
                cwd: REPO_ROOT,
                roots
            }
        ),
        EXPECTED_SKILL
    );
    assert.deepEqual(
        identifySkillRead("read_file", { path: path.join(SKILL_ROOT, "staging") + "/../orchestration/SKILL.md" }, { roots }),
        EXPECTED_SKILL
    );

    const homeRoot = path.join(homedir(), "skills");
    assert.deepEqual(
        identifySkillRead(
            "read_file",
            { path: "~/skills/example/SKILL.md" },
            {
                roots: [homeRoot]
            }
        ),
        { skill: "example", root: homeRoot }
    );
    assert.equal(
        identifySkillRead(
            "read_file",
            { path: "~another/skills/SKILL.md" },
            {
                roots: [homeRoot]
            }
        ),
        null
    );
});

test("identifySkillRead recognizes only canonical and curated skill documents", () => {
    assert.deepEqual(identifySkillRead("read_file", { path: CANONICAL_SKILL }, { roots }), EXPECTED_SKILL);
    const curated = path.join(SKILL_ROOT, ".curated", "react-best-practices");
    assert.deepEqual(
        identifySkillRead(
            "read_file",
            { path: path.join(curated, "SKILL.md") },
            {
                roots
            }
        ),
        { skill: "react-best-practices", root: SKILL_ROOT }
    );
    for (const candidate of [
        null,
        "",
        NON_SKILL,
        path.join(SKILL_ROOT, "orchestration", "references", "SKILL.md"),
        path.join(SKILL_ROOT, ".curated", "SKILL.md"),
        path.join(curated, "rules", "SKILL.md"),
        path.join(`${SKILL_ROOT}-elsewhere`, "orchestration", "SKILL.md")
    ]) {
        assert.equal(identifySkillRead("read_file", { path: candidate }, { roots }), null, String(candidate));
    }
});

test("identifySkillRead recognizes native file reads and leaves filesystem MCP calls to the gateway", () => {
    for (const [tool, input] of [
        ["read_file", { file_path: CANONICAL_SKILL }],
        ["view_file", { AbsolutePath: CANONICAL_SKILL }],
        ["view", { file: CANONICAL_SKILL }],
        ["cat_file", { targetFile: CANONICAL_SKILL }],
        ["read", { files: [CANONICAL_SKILL] }],
        ["read_text_file", { path: CANONICAL_SKILL }]
    ] as const) {
        assert.deepEqual(identifySkillRead(tool, input, { roots }), EXPECTED_SKILL, tool);
    }
    for (const tool of ["write_file", "edit_file"]) {
        assert.equal(identifySkillRead(tool, { path: CANONICAL_SKILL }, { roots }), null);
    }
    for (const tool of [
        "mcp__filesystem__read_text_file",
        "filesystem__read_text_file",
        "filesystem-read_text_file",
        "filesystem/read_text_file",
        "filesystem.read_text_file"
    ]) {
        assert.equal(filesystemMcpBareToolName(tool), "read_text_file", tool);
        assert.equal(identifySkillRead(tool, { path: CANONICAL_SKILL }, { roots }), null, tool);
    }
    assert.equal(filesystemMcpBareToolName("mcp__filesystem__read.v2"), "read.v2");
    assert.equal(filesystemMcpBareToolName("mcp__filesystem__read-file"), "read-file");
    for (const invalid of [
        "read_text_file",
        "mcp__filesystem",
        "mcp__filesystem__bad__tool",
        "MCP__filesystem__read_text_file",
        "mcp__filesystem__read file",
        "mcp__code-graph__read_text_file"
    ]) {
        assert.equal(filesystemMcpBareToolName(invalid), null, invalid);
    }
});

test("identifyFilesystemSkillReads reports every distinct skill a gateway filesystem read names", () => {
    const secondSkill = path.join(SKILL_ROOT, "ccc", "SKILL.md");
    assert.deepEqual(identifyFilesystemSkillReads("read_text_file", { path: CANONICAL_SKILL }, { roots }), [EXPECTED_SKILL]);
    assert.deepEqual(
        identifyFilesystemSkillReads("read_multiple_files", { paths: ["", NON_SKILL, CANONICAL_SKILL, secondSkill, CANONICAL_SKILL] }, { roots }),
        [EXPECTED_SKILL, { skill: "ccc", root: SKILL_ROOT }]
    );
    assert.deepEqual(identifyFilesystemSkillReads("write_file", { path: CANONICAL_SKILL }, { roots }), []);
    assert.deepEqual(identifyFilesystemSkillReads("read_text_file", { path: NON_SKILL }, { roots }), []);
    assert.deepEqual(identifyFilesystemSkillReads("read_text_file", null, { roots }), []);
});

test("identifySkillRead handles shell request shapes and picks the first matching skill", () => {
    const secondSkill = path.join(SKILL_ROOT, "ccc", "SKILL.md");
    for (const input of [
        `cat "${NON_SKILL}" && head -n 50 "${CANONICAL_SKILL}" "${secondSkill}"`,
        { command: { cmd: `cat '${CANONICAL_SKILL}'` } },
        { cmd: ["head", "-n", "50", `"${CANONICAL_SKILL}"`] },
        `sed -n "1,20p" "${CANONICAL_SKILL}" | grep foo`
    ]) {
        assert.deepEqual(identifySkillRead("exec_command", input, { roots }), EXPECTED_SKILL);
    }

    const homeRoot = path.join(homedir(), "skills with spaces");
    assert.deepEqual(identifySkillRead("bash", 'sed -n "1,20p" "~/skills with spaces/example/SKILL.md"', { roots: [homeRoot] }), {
        skill: "example",
        root: homeRoot
    });

    for (const command of [
        `sed "s/a/b/" "${CANONICAL_SKILL}"`,
        `cat "${NON_SKILL}" && echo "${CANONICAL_SKILL}"`,
        `cat "${path.relative(REPO_ROOT, CANONICAL_SKILL)}"`
    ]) {
        assert.equal(identifySkillRead("bash", command, { cwd: REPO_ROOT, roots }), null, command);
    }
});
