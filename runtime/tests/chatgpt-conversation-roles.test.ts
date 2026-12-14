import assert from "node:assert/strict";
import test from "node:test";

import { createChatgptConversationRoleStore } from "../src/shared/chatgpt-conversation-roles.ts";

const CONVERSATION = "0123456789abcdef01234567";
const SECOND_CONVERSATION = "76543210fedcba9876543210";
const THIRD_CONVERSATION = "111111111111111111111111";
const FOURTH_CONVERSATION = "222222222222222222222222";
const EXECUTION_ID = "8f1f4d0c-9a6b-4d2e-8f3a-1b2c3d4e5f60";
const OTHER_EXECUTION_ID = "3a2b1c0d-9e8f-4a7b-8c9d-0e1f2a3b4c5d";

const delegation = {
    workerSession: "worker-session",
    coordinatorSession: "coordinator-session",
    workspace: "/Users/example/project"
};

const store = (): ReturnType<typeof createChatgptConversationRoleStore> => createChatgptConversationRoleStore(process.env.CODEX_HOME!);

test("a binding carries the delegation of the execution it was stamped for", () => {
    const roles = store();
    const issued = roles.issueChallenge("worker", delegation);
    assert.equal(roles.stampExecution(issued.id, EXECUTION_ID), true);
    const binding = roles.confirm(issued.challenge, CONVERSATION);
    assert.ok(binding);
    assert.equal(binding.role, "worker");
    assert.deepEqual(binding.delegation, { ...delegation, executionId: EXECUTION_ID });
    assert.deepEqual(roles.bindingFor(CONVERSATION)?.delegation, { ...delegation, executionId: EXECUTION_ID });
    assert.equal(roles.bindingOf(issued.id)?.conversationKey, CONVERSATION);
    assert.equal(roles.roleOf(CONVERSATION), "worker");
});

test("a challenge no admitted turn stamped authorizes no delegated work", () => {
    const roles = store();
    const issued = roles.issueChallenge("worker", delegation);
    const binding = roles.confirm(issued.challenge, CONVERSATION);
    assert.ok(binding);
    assert.equal(binding.role, "worker");
    assert.equal(binding.delegation, undefined, "an unstamped challenge cannot authorize a delegation");
});

test("one challenge authorizes one execution", () => {
    const roles = store();
    const issued = roles.issueChallenge("worker", delegation);
    assert.equal(roles.stampExecution(issued.id, EXECUTION_ID), true);
    assert.equal(roles.stampExecution(issued.id, OTHER_EXECUTION_ID), false, "a stamped challenge cannot be re-pointed");
    const binding = roles.confirm(issued.challenge, SECOND_CONVERSATION);
    assert.equal(binding?.delegation?.executionId, EXECUTION_ID);
});

test("a challenge without a delegation is never stamped", () => {
    const roles = store();
    const issued = roles.issueChallenge("worker");
    assert.equal(roles.stampExecution(issued.id, EXECUTION_ID), false);
    const binding = roles.confirm(issued.challenge, THIRD_CONVERSATION);
    assert.equal(binding?.delegation, undefined);
});

test("a challenge binds one conversation and a revoked binding authorizes nothing", () => {
    const roles = store();
    const issued = roles.issueChallenge("worker", delegation);
    assert.equal(roles.stampExecution(issued.id, EXECUTION_ID), true);
    assert.equal(roles.confirm(issued.challenge, FOURTH_CONVERSATION)?.role, "worker");
    assert.equal(roles.confirm(issued.challenge, SECOND_CONVERSATION), null, "a challenge binds once");
    assert.equal(roles.revokeBinding(FOURTH_CONVERSATION), true);
    assert.equal(roles.bindingFor(FOURTH_CONVERSATION), null);
    assert.equal(roles.roleOf(FOURTH_CONVERSATION), null);
});
