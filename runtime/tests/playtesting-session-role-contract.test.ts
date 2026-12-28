/**
Who owns each part of the Playtesting session-role vocabulary: Core owns the
service roles a credential binds, the Runtime owns the session roles around
them.
*/
import assert from "node:assert/strict";
import test from "node:test";

import { type AgentRole, CONTROL_API_PLAYTESTING_SERVICE_ROLES, PLAYTESTS_ANALYST_ROLE } from "@simulatorlife/autodev-core";

import { resolvePlaytestingSessionContext } from "../src/control-api/playtesting-session-context.ts";
import type { PlaytestControlApiRunClientOptions } from "../src/playtesting/control-api-run-control-client.ts";
import { type PlaytestMcpSession, type PlaytestRunControlActor, PlaytestSessionContextError } from "../src/playtesting/run-control.ts";
import {
    PLAYTEST_CONTROL_API_CLIENT_ROLES,
    PLAYTEST_CONTROL_VIEWER_ROLE,
    type PlaytestControlApiClientRole,
    PLAYTESTING_SESSION_ROLES,
    type PlaytestRunControlRole
} from "../src/playtesting/session-roles.ts";

const WORKSPACE_ID = "fixture/session-roles";
const SESSION_ACTOR = "agent-1";

/**
The roles the Runtime supplies itself, the ones a scoped credential does not
bind to.
*/
const RUNTIME_SESSION_ROLES = ["orchestrator", PLAYTEST_CONTROL_VIEWER_ROLE] as const;

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const runControlActorRoleParity: AreMutuallyAssignable<PlaytestRunControlActor["role"], PlaytestRunControlRole> = true;
const runControlRoleHasCoreAgentRole: AgentRole extends PlaytestRunControlRole ? true : false = true;
const clientSessionRoleParity: AreMutuallyAssignable<PlaytestControlApiRunClientOptions["sessionRole"], PlaytestControlApiClientRole> = true;

function sessionHeader(session: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
}

/**
The trusted session an operator's own request carries.
*/
function resolveOperatorSession(role: string): PlaytestMcpSession {
    return resolvePlaytestingSessionContext({
        rawHeader: sessionHeader({ workspaceId: WORKSPACE_ID, role, actor: SESSION_ACTOR }),
        actor: { actor: "operator-1", role: "operator" },
        workspaceId: WORKSPACE_ID,
        requiresSessionHeader: false
    });
}

/**
The trusted session a scoped Playtesting credential carries.
*/
function resolveServiceSession(role: string, trustedSessionRole: string): PlaytestMcpSession {
    return resolvePlaytestingSessionContext({
        rawHeader: sessionHeader({ workspaceId: WORKSPACE_ID, role, actor: SESSION_ACTOR }),
        actor: { actor: "autodev-playtesting-runtime", role: "operator", playtestingService: true },
        workspaceId: WORKSPACE_ID,
        requiresSessionHeader: true,
        trustedSessionRole
    });
}

function matchesSessionError(status: number, code: string): (error: unknown) => boolean {
    return (error: unknown) => error instanceof PlaytestSessionContextError && error.status === status && error.code === code;
}

test("the Runtime session vocabulary is Core's service roles plus the Runtime's own session roles", () => {
    assert.deepEqual([...RUNTIME_SESSION_ROLES], ["orchestrator", PLAYTEST_CONTROL_VIEWER_ROLE]);
    assert.deepEqual([...PLAYTESTING_SESSION_ROLES], [...CONTROL_API_PLAYTESTING_SERVICE_ROLES, ...RUNTIME_SESSION_ROLES]);
    assert.equal(PLAYTESTING_SESSION_ROLES.length, 5);
    assert.deepEqual(new Set(PLAYTESTING_SESSION_ROLES), new Set(["control-viewer", "operator", "orchestrator", "root", "validator"]));
});

test("the run-control actor derives from Core agent roles and the Runtime viewer role", () => {
    assert.equal(runControlActorRoleParity, true);
    assert.equal(runControlRoleHasCoreAgentRole, true);
    assert.equal(clientSessionRoleParity, true);
    assert.deepEqual([...PLAYTEST_CONTROL_API_CLIENT_ROLES], [PLAYTESTS_ANALYST_ROLE, ...CONTROL_API_PLAYTESTING_SERVICE_ROLES]);
});

test("Core's service-role contract is not widened to the Runtime's session roles", () => {
    for (const role of RUNTIME_SESSION_ROLES) {
        assert.equal((CONTROL_API_PLAYTESTING_SERVICE_ROLES as readonly string[]).includes(role), false, `${role} is not a Core service role`);
    }
});

test("every role in the composed vocabulary is accepted as a session role", () => {
    for (const role of PLAYTESTING_SESSION_ROLES) {
        // The role a trusted session carries.
        const accepted: (typeof PLAYTESTING_SESSION_ROLES)[number] = role;
        assert.equal(resolveOperatorSession(accepted).role, accepted);
    }
});

test("a role outside the composed vocabulary is refused", () => {
    for (const role of ["viewer", "worker", "playtester"]) {
        assert.throws(() => resolveOperatorSession(role), matchesSessionError(400, "autodev_control_playtesting_invalid_session"));
    }
});

test("a scoped Playtesting credential binds a Core service role and nothing else", () => {
    for (const role of CONTROL_API_PLAYTESTING_SERVICE_ROLES) {
        assert.equal(resolveServiceSession(role, role).role, role);
    }
    for (const role of RUNTIME_SESSION_ROLES) {
        assert.throws(() => resolveServiceSession(role, "root"), matchesSessionError(403, "autodev_control_playtesting_forbidden"));
    }
});

test("a Control API viewer's session carries the Runtime's own viewer role", () => {
    const viewer = resolvePlaytestingSessionContext({
        rawHeader: sessionHeader({ workspaceId: WORKSPACE_ID, role: "control-viewer", actor: "viewer-1" }),
        actor: { actor: "viewer-1", role: "viewer" },
        workspaceId: WORKSPACE_ID,
        requiresSessionHeader: false
    });
    assert.equal(viewer.role, "control-viewer");
    assert.throws(
        () =>
            resolvePlaytestingSessionContext({
                rawHeader: sessionHeader({ workspaceId: WORKSPACE_ID, role: "root", actor: "viewer-1" }),
                actor: { actor: "viewer-1", role: "viewer" },
                workspaceId: WORKSPACE_ID,
                requiresSessionHeader: false
            }),
        matchesSessionError(403, "autodev_control_playtesting_forbidden")
    );
});
