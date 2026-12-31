import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";

import { CONTROL_API_OPERATIONS_PATH, CONTROL_API_SKILLS_OPERATION_NAME } from "@simulatorlife/autodev-core";
import { executionContractRevision } from "@simulatorlife/autodev-data";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { getDefaultUsageTracker } from "../src/router/usage.ts";
import { contractRoleSkills, type ExecutionContract, reloadExecutionContract, workspaceIdFromKey } from "../src/shared/execution-contract.ts";
import { installControlApiCredential, responseRecorder } from "./support/control-api-harness.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

/**
A skill's reachability comes from where it is installed, and the assignment
follows it: a skill inside a repository belongs to that repository's
workspace alone. These tests are about the read that says where a skill is
and the write that refuses to put it anywhere else.
*/

const SERVICE_TOKEN = "s".repeat(64);
const OPERATOR_ACTOR = "test-operator";
const WORKSPACE = "SimulatorLife/AutoDev";
const SKILLS_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_SKILLS_OPERATION_NAME}`;

function request(method: string, url: string, actor: string, body?: Record<string, unknown>): IncomingMessage {
    const headers: Record<string, string> = {
        host: "127.0.0.1",
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": actor
    };
    if (body) headers["content-type"] = "application/json";
    return Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
        method,
        url,
        headers
    }) as IncomingMessage;
}

interface SkillRow {
    readonly name: string;
    readonly roles: string[];
    readonly roleAssignment: string;
    readonly scope: string | null;
    readonly scopeLocation: string | null;
    readonly workspace: string | null;
    readonly observedUse: number | null;
    readonly observedError: number | null;
}

interface Harness {
    readonly repositoryRoot: string;
    readonly contractPath: string;
    readonly revision: () => string;
    readonly contract: () => {
        roles: Record<string, { skills?: string[] }>;
        workspaces?: Record<string, { roles?: Record<string, { skills?: string[] }> }>;
    };
    readonly restore: () => void;
    readonly call: (
        method: string,
        pathname: string,
        body?: Record<string, unknown>
    ) => Promise<{
        status: number;
        body: Record<string, unknown> | null;
    }>;
}

/**
A repository with two catalogue skills -- one installed inside it, one
installed nowhere -- and the execution contract the assignment writes.
*/
function harness(t: TestContext): Harness {
    // The fixture root belongs to the test context: it is gone when the test
    // finishes, whether the test passed, failed or returned early.
    const root = realpathSync(temporaryDirectory(t, "autodev-skill-scope-"));
    const repositoryRoot = join(root, "repo");
    for (const name of ["release-checklist", "repo-only"]) {
        const skillDirectory = join(repositoryRoot, ".rulesync", "skills", name);
        mkdirSync(skillDirectory, { recursive: true });
        writeFileSync(join(skillDirectory, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\nBody.\n`, "utf8");
    }
    // The repo scope: a real directory inside the repository, which is where
    // Codex looks for a project's own skills.
    const installed = join(repositoryRoot, ".agents", "skills", "repo-only");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "SKILL.md"), "---\nname: repo-only\ndescription: The repo-only skill.\n---\n\nBody.\n", "utf8");
    mkdirSync(join(repositoryRoot, ".git"), { recursive: true });
    writeFileSync(join(repositoryRoot, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/SimulatorLife/AutoDev.git\n', "utf8");
    // The workspace catalogue: a remote names a project, and the catalogue is
    // what says which projects are workspaces here.
    mkdirSync(join(repositoryRoot, "config"), { recursive: true });
    writeFileSync(
        join(repositoryRoot, "config", "workspaces.json"),
        `${JSON.stringify(
            {
                schema: "autodev-workspaces-v1",
                workspaces: [
                    {
                        id: WORKSPACE,
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: null
                    }
                ]
            },
            null,
            2
        )}\n`,
        "utf8"
    );
    const contractPath = join(root, "execution-contract.json");
    writeFileSync(
        contractPath,
        `${JSON.stringify(
            {
                roles: {
                    orchestrator: { kind: "primary", skills: [] },
                    worker: { kind: "subagent", skills: [] }
                },
                providers: {}
            },
            null,
            2
        )}\n`,
        "utf8"
    );

    const previous = {
        contract: process.env.CODEX_EXECUTION_CONTRACT_FILE,
        home: process.env.HOME,
        codexHome: process.env.CODEX_HOME
    };
    process.env.CODEX_EXECUTION_CONTRACT_FILE = contractPath;
    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: OPERATOR_ACTOR });
    // The scope read looks at the operator's own skills as well as the
    // repository's, so a test that left the real home in place would read the
    // machine's installation rather than the fixture's.
    process.env.HOME = join(root, "home");
    process.env.CODEX_HOME = join(root, "codex-home");
    mkdirSync(process.env.HOME, { recursive: true });
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    reloadExecutionContract();
    getDefaultUsageTracker().resetUsageTelemetry();

    const restoreEnvironment = (name: string, value: string | undefined): void => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    };

    return {
        repositoryRoot,
        contractPath,
        revision: () => executionContractRevision(readFileSync(contractPath, "utf8")),
        contract: () =>
            JSON.parse(readFileSync(contractPath, "utf8")) as {
                roles: Record<string, { skills?: string[] }>;
                workspaces?: Record<string, { roles?: Record<string, { skills?: string[] }> }>;
            },
        restore: () => {
            restoreEnvironment("CODEX_EXECUTION_CONTRACT_FILE", previous.contract);
            restoreCredential();
            restoreEnvironment("HOME", previous.home);
            restoreEnvironment("CODEX_HOME", previous.codexHome);
            reloadExecutionContract();
            getDefaultUsageTracker().resetUsageTelemetry();
        },
        call: async (method, pathname, body) => {
            const response = responseRecorder();
            await didHandleControlApiRequest(request(method, pathname, OPERATOR_ACTOR, body), response, pathname, { repositoryRoot });
            let parsed: Record<string, unknown> | null = null;
            if (response.body) {
                try {
                    const envelope = JSON.parse(response.body) as Record<string, unknown>;
                    parsed = (envelope.data as Record<string, unknown> | undefined) ?? envelope;
                } catch {
                    parsed = null;
                }
            }
            return { status: response.statusCode, body: parsed };
        }
    };
}

function skillRows(body: unknown): SkillRow[] {
    return (body as { skills?: SkillRow[] }).skills ?? [];
}

function skillRow(body: unknown, name: string): SkillRow | undefined {
    return skillRows(body).find((row) => row.name === name);
}

test("the read says where a skill is installed and which workspace it belongs to", async (t) => {
    const h = harness(t);
    try {
        const response = await h.call("GET", SKILLS_OPERATION_PATH);
        assert.equal(response.status, 200);

        const repositoryOnly = skillRow(response.body, "repo-only");
        assert.equal(repositoryOnly?.scope, "repo");
        assert.equal(repositoryOnly?.scopeLocation, join(h.repositoryRoot, ".agents", "skills", "repo-only"));
        assert.equal(repositoryOnly?.workspace, WORKSPACE);
        // Its repository installs it and no role list names it.
        assert.equal(repositoryOnly?.roleAssignment, "default");
        assert.deepEqual(repositoryOnly?.roles, ["orchestrator", "worker"]);

        // In the catalogue and installed nowhere: a skill no agent can reach.
        const uninstalled = skillRow(response.body, "release-checklist");
        assert.equal(uninstalled?.scope, null);
        assert.equal(uninstalled?.scopeLocation, null);
        assert.equal(uninstalled?.workspace, null);
        assert.equal(uninstalled?.roleAssignment, "unavailable");
        assert.deepEqual(uninstalled?.roles, []);
    } finally {
        h.restore();
    }
});

test("observed skill reads report uses and failed reads as separate counts", async (t) => {
    const h = harness(t);
    try {
        const tracker = getDefaultUsageTracker();
        tracker.recordSkillRead({
            eventId: "read:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            skill: "release-checklist",
            outcome: "read",
            workspace: "ws-skill-scope"
        });
        tracker.recordSkillRead({
            eventId: "read:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            skill: "release-checklist",
            outcome: "read",
            workspace: "ws-skill-scope"
        });
        tracker.recordSkillRead({
            eventId: "read:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            skill: "release-checklist",
            outcome: "error",
            workspace: "ws-skill-scope"
        });

        const response = await h.call("GET", SKILLS_OPERATION_PATH);
        assert.equal(response.body?.telemetryObserved, true);
        const observedRow = skillRow(response.body, "release-checklist");
        // A failed read delivered no skill: it is a failure, not a use.
        assert.equal(observedRow?.observedUse, 2);
        assert.equal(observedRow?.observedError, 1);
        assert.equal(Object.hasOwn(observedRow ?? {}, "observedExposure"), false);
        // While skill reads are observed, a skill with no read in the window
        // was read zero times: a measured zero, not an unobserved count.
        assert.equal(skillRow(response.body, "repo-only")?.observedUse, 0);
        assert.equal(skillRow(response.body, "repo-only")?.observedError, 0);
    } finally {
        h.restore();
    }
});

test("no skill telemetry at all is reported as not observed", async (t) => {
    const h = harness(t);
    try {
        const response = await h.call("GET", SKILLS_OPERATION_PATH);
        assert.equal(response.body?.telemetryObserved, false);
        assert.equal(skillRow(response.body, "release-checklist")?.observedUse, null);
    } finally {
        h.restore();
    }
});

test("a workspace adds skills to a role and changes nothing else", () => {
    const contract = {
        roles: {
            worker: { mcp: ["one"], skills: ["global-skill"], readOnly: false }
        },
        workspaces: {
            [WORKSPACE]: {
                roles: { worker: { skills: ["repo-only"] } }
            }
        }
    } as unknown as ExecutionContract;

    assert.deepEqual(contractRoleSkills(contract, "worker", WORKSPACE), ["repo-only"]);
    // A workspace that declares nothing for the role grants it nothing, and a
    // workspace the contract does not know is not a workspace.
    assert.deepEqual(contractRoleSkills(contract, "worker", null), []);
    assert.deepEqual(contractRoleSkills(contract, "worker", "other/project"), []);
    assert.deepEqual(contractRoleSkills(contract, "orchestrator", WORKSPACE), []);
});

test("only an owner/repository key names a workspace", () => {
    assert.equal(workspaceIdFromKey("SimulatorLife/AutoDev"), WORKSPACE);
    assert.equal(workspaceIdFromKey(" AutoDev "), null);
    assert.equal(workspaceIdFromKey("ws_0123456789ab"), null);
    assert.equal(workspaceIdFromKey(undefined), null);
    assert.equal(workspaceIdFromKey(["SimulatorLife/AutoDev"]), null);
});
